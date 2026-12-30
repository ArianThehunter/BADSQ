/**
 * Data access for the researcher admin surfaces built in Phase 3:
 * RatingQueue, ParticipantsView, HealthView. All three are read/write only
 * for an allowlisted researcher (RLS enforces this on every table below) —
 * this file does no authorization of its own beyond what the queries already
 * require.
 *
 * Queries are done as several flat selects + client-side joins rather than
 * nested PostgREST embeds, deliberately: the schema has more than one FK path
 * between some of these tables (e.g. responses -> sessions -> participants),
 * and an ambiguous embed either needs a relationship hint that becomes stale
 * the moment a second FK is added, or fails outright. A few extra round trips
 * to an internal researcher tool with no real-time requirement is a fine
 * trade for not maintaining that.
 */

import { supabase } from './supabaseClient';
import type { Database } from '../types/database.types';
import { signedUrl, AUDIO_BUCKET } from './media';

function fail(context: string, error: { message: string; code?: string } | null): never {
  throw new Error(`${context}: ${error?.code ? `${error.code} ` : ''}${error?.message ?? 'unknown error'}`);
}

/**
 * PostgREST's default row cap per request.
 *
 * A plain `.select()` past this SILENTLY TRUNCATES rather than erroring, which
 * is the worst possible failure for a work queue: it just stops showing work.
 * At 17 recordings per participant the rating queue reaches 1000 rows at about
 * 59 participants, so every list that can grow with the dataset pages.
 */
const PAGE_SIZE = 1000;

/**
 * Thrown when a rating write did not apply because the recording had changed
 * since the rater was shown it — almost always a second researcher having
 * rated it first. Distinct from a transport failure so the UI can tell the
 * rater what actually happened and refresh, rather than reporting an error.
 */
export class RatingConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RatingConflictError';
  }
}

// ---------------------------------------------------------------- rating queue

/** A reviewer's judgment on one recording. NULL/absent = not yet reviewed,
 * which is deliberately distinct from 'unclear' (reviewed, but unusable). */
export type AudioVerdict = 'correct' | 'incorrect' | 'unclear';

export type RatingQueueRow = {
  audioId: string;
  responseId: string;
  storagePath: string;
  mimeType: string | null;
  durationMs: number | null;
  /** 0 means the take produced no audio at all — the file is silent. Surfaced
   *  so a rater sees an empty recording for what it is. */
  fileSizeBytes: number | null;
  ratingStatus: string;
  isReliabilitySubsample: boolean;
  notes: string | null;
  verdict: AudioVerdict | null;
  primaryRating: boolean | null;
  itemCode: string;
  stimulusText: string | null;
  correctAnswer: string | null;
  domain: string;
  subdomain: string | null;
  participantId: string | null;
  anonymizedCode: string | null;
  classGrade: number | null;
  uploadedAt: string;
};

export type RecordingFilter = {
  /** Include recordings already reviewed. Ignored when `participantId` is set:
   * a single participant's page always shows every recording of theirs. */
  includeRated?: boolean;
  participantId?: string;
};

export type RatingQueueCounts = { pending: number; reviewed: number; unclear: number };

/**
 * Header counts, WITHOUT fetching a single recording row.
 *
 * RatingQueue used to derive these by fetching every recording ever collected
 * (`includeRated: true`) on every mount and on every window focus. That is
 * fine at hundreds of recordings; it is not a viable pattern once the count
 * reaches the thousands this study is heading toward, where "just to show a
 * number in the header" would mean re-downloading the entire history of the
 * project on every tab switch. `head: true` asks Postgres for a row count and
 * returns zero rows over the wire.
 */
export async function getRatingQueueCounts(): Promise<RatingQueueCounts> {
  const [{ count: pending, error: e1 }, { count: reviewed, error: e2 }, { count: unclear, error: e3 }] =
    await Promise.all([
      supabase.from('audio_recordings').select('id', { count: 'exact', head: true }).eq('rating_status', 'pending'),
      supabase.from('audio_recordings').select('id', { count: 'exact', head: true }).eq('rating_status', 'rated'),
      supabase.from('audio_recordings').select('id', { count: 'exact', head: true }).eq('primary_verdict', 'unclear'),
    ]);
  for (const e of [e1, e2, e3]) if (e) fail('Could not load rating queue counts', e);
  return { pending: pending ?? 0, reviewed: reviewed ?? 0, unclear: unclear ?? 0 };
}

/**
 * The fixed set of subtasks that ever produce audio, read from the item bank
 * rather than derived from whatever recordings happen to be loaded.
 *
 * Deriving this from the fetched rows (the original implementation) meant the
 * filter dropdown silently lost a subdomain the moment every recording in it
 * had been rated and the default view stopped fetching rated rows -- the
 * option a researcher most wants ("show me 2.6 specifically") would vanish
 * exactly when that subtask was fully caught up.
 */
export async function getAudioSubdomains(): Promise<string[]> {
  const { data, error } = await supabase
    .from('items')
    .select('subdomain')
    .eq('response_format', 'AUDIO_RECORD')
    .not('subdomain', 'is', null);
  if (error) fail('Could not load audio subdomains', error);
  return [...new Set((data ?? []).map((r) => r.subdomain as string))].sort();
}

type RatingQueueViewRow = Database['public']['Views']['rating_queue_v1']['Row'];

function toRatingQueueRow(r: RatingQueueViewRow): RatingQueueRow {
  return {
    audioId: r.audio_id,
    responseId: r.response_id,
    storagePath: r.storage_path,
    mimeType: r.mime_type,
    durationMs: r.duration_ms,
    fileSizeBytes: r.file_size_bytes,
    ratingStatus: r.rating_status,
    isReliabilitySubsample: r.is_reliability_subsample,
    notes: r.notes,
    verdict: (r.primary_verdict as AudioVerdict | null) ?? null,
    primaryRating: r.primary_rating,
    itemCode: r.item_code,
    stimulusText: r.stimulus_text,
    correctAnswer: r.correct_answer,
    domain: r.domain,
    subdomain: r.subdomain,
    participantId: r.participant_id,
    anonymizedCode: r.anonymized_code,
    classGrade: r.class_grade,
    uploadedAt: r.uploaded_at,
  };
}

/** Thin wrapper kept for the Rating Queue's own call site. */
export function listRatingQueue(includeRated: boolean): Promise<RatingQueueRow[]> {
  return listRecordings({ includeRated });
}

/**
 * Audio recordings with everything a reviewer needs to judge one: the item it
 * answers, that item's reference answer, and which participant produced it.
 * Backs both the Rating Queue (all pending work) and a single participant's
 * recordings panel (`participantId`).
 */
export async function listRecordings(filter: RecordingFilter = {}): Promise<RatingQueueRow[]> {
  // PAGED. This was a single unbounded select; past PostgREST's 1000-row cap it
  // would have silently stopped showing recordings rather than erroring, and at
  // 17 per participant that arrives at roughly 59 participants.
  const rows: RatingQueueViewRow[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    let query = supabase
      .from('rating_queue_v1')
      .select('*')
      .order('uploaded_at', { ascending: true })
      .range(from, from + PAGE_SIZE - 1);

    if (filter.participantId) {
      query = query.eq('participant_id', filter.participantId);
    } else if (!filter.includeRated) {
      query = query.eq('rating_status', 'pending');
    }

    const { data, error } = await query;
    if (error) fail('Could not load the rating queue', error);
    if (!data || data.length === 0) break;
    rows.push(...data);
    if (data.length < PAGE_SIZE) break;
  }

  return rows.map(toRatingQueueRow);
}

export function signedRatingAudioUrl(storagePath: string): Promise<string> {
  return signedUrl(AUDIO_BUCKET, storagePath, 300);
}

/**
 * Records a reviewer's free-text note and marks the recording reviewed. Never
 * touches `responses.is_correct` — see submitPrimaryRating's doc comment for
 * why that stays NULL regardless of anything set here.
 */
export async function saveRecordingNotes(audioId: string, notes: string): Promise<void> {
  // WRITES ONLY THE NOTE. It used to also stamp primary_rater_id and set
  // rating_status = 'rated', which meant that adding a note to a recording
  // somebody ELSE had rated silently reassigned authorship of their verdict:
  // the verdict stayed theirs, the attribution became yours, and nothing
  // recorded the change. A note is an annotation, not a judgement.
  const { error } = await supabase
    .from('audio_recordings')
    .update({ notes: notes.trim() || null })
    .eq('id', audioId);
  if (error) fail('Could not save the note', error);
}

/**
 * Records a researcher's correct/incorrect judgment on `audio_recordings.primary_rating`.
 *
 * CHANGED IN MIGRATION 0010, RESTORED IN MIGRATION 0013: this used to propagate onto
 * `responses.is_correct` via the `propagate_audio_rating` trigger (migration 0001), which
 * was neutered in 0010 when the decision became "correctness is decided later by an
 * offline model against the raw audio, not a human's live click." That decision on
 * `responses.is_correct` is UNCHANGED — this function still never touches `responses`.
 * What changed back: the user wants this judgment available as its own column (alongside
 * a playable URL) in the full CSV export, so researchers reviewing the export can see
 * both without needing the model's output yet. `primary_rating` was always still in the
 * schema, just unused by the UI between 0010 and 0013.
 */
export async function submitAudioVerdict(
  audioId: string,
  verdict: AudioVerdict,
  raterId: string,
  /**
   * What the rater was SHOWN as the current verdict — null for an unrated
   * recording. The write only applies if that is still true, which turns a
   * silent cross-researcher overwrite into a visible, resolvable conflict.
   */
  expectedCurrentVerdict: AudioVerdict | null,
): Promise<void> {
  let query = supabase
    .from('audio_recordings')
    .update({
      primary_verdict: verdict,
      // Two-state projection kept in sync so the long-standing export column
      // `audio_marked_correct` keeps its meaning. 'unclear' has no boolean
      // equivalent, so it lands as NULL there and is only distinguishable via
      // `audio_review_verdict` (migration 0021).
      primary_rating: verdict === 'correct' ? true : verdict === 'incorrect' ? false : null,
      primary_rater_id: raterId,
      primary_rated_at: new Date().toISOString(),
      rating_status: 'rated',
    })
    .eq('id', audioId);

  // Optimistic concurrency. `.is(null)` for a first rating, `.eq(expected)` for
  // a deliberate revision: either way the row must still look the way the rater
  // was shown it. Without this the UPDATE was unconditional, and rater B —
  // whose queue predated A's write — silently replaced A's verdict and A's
  // authorship with no error and no trace.
  query =
    expectedCurrentVerdict === null
      ? query.is('primary_verdict', null)
      : query.eq('primary_verdict', expectedCurrentVerdict);

  const { data, error } = await query.select('id');
  if (error) fail('Could not save the verdict', error);
  if (!data || data.length === 0) {
    throw new RatingConflictError(
      'Another researcher rated this recording while it was open. Nothing was overwritten — refresh to see their verdict.',
    );
  }
}

/**
 * Recordings this rater may give an INDEPENDENT SECOND rating to.
 *
 * The filter is the whole methodology, so it is worth stating precisely:
 *   - is_reliability_subsample  -- only the randomly pre-assigned ~20%.
 *   - primary_verdict is not null -- a first rating exists to agree or
 *     disagree with.
 *   - primary_rater_id <> me    -- agreement between a person and themselves
 *     is not agreement. Also enforced by a CHECK constraint (migration 0026),
 *     because a UI-only rule is one refactor away from lapsing.
 *   - secondary_verdict is null -- not already second-rated.
 *
 * CRITICAL: this deliberately does NOT select primary_verdict, primary_rating
 * or notes. The second rating has to be blind -- a rater who can see the first
 * judgement is anchored by it, and the resulting kappa measures compliance
 * rather than agreement. Those columns are readable by this role, so the
 * blinding is a property of what this query asks for; keep it that way.
 */
export async function listSecondRatingQueue(raterId: string): Promise<RatingQueueRow[]> {
  // Reads rating_queue_v1 like the first-pass queue, but with an EXPLICIT
  // column list rather than '*'. The view exposes primary_verdict, notes and
  // anonymized_code; selecting them here would hand the second rater exactly
  // the context the blinding exists to withhold. The blinding remains a
  // property of what this query asks for -- keep it that way.
  const { data: recordings, error } = await supabase
    .from('rating_queue_v1')
    .select(
      'audio_id, response_id, storage_path, mime_type, duration_ms, file_size_bytes, rating_status, is_reliability_subsample, uploaded_at, item_code, stimulus_text, correct_answer, domain, subdomain',
    )
    .eq('is_reliability_subsample', true)
    .not('primary_verdict', 'is', null)
    .neq('primary_rater_id', raterId)
    .is('secondary_verdict', null)
    .order('uploaded_at', { ascending: true });
  if (error) fail('Could not load the second-rating queue', error);

  return (recordings ?? []).map((r) => ({
    audioId: r.audio_id,
    responseId: r.response_id,
    storagePath: r.storage_path,
    mimeType: r.mime_type,
    durationMs: r.duration_ms,
    fileSizeBytes: r.file_size_bytes,
    ratingStatus: r.rating_status,
    isReliabilitySubsample: r.is_reliability_subsample,
    // Blinded on purpose -- see the doc comment above.
    notes: null,
    verdict: null,
    primaryRating: null,
    itemCode: r.item_code,
    stimulusText: r.stimulus_text,
    correctAnswer: r.correct_answer,
    domain: r.domain,
    subdomain: r.subdomain,
    // Participant identity is not needed to judge a recording and is not
    // selected here, keeping the second pass as context-free as possible.
    participantId: null,
    anonymizedCode: null,
    classGrade: null,
    uploadedAt: r.uploaded_at,
  }));
}

/**
 * Store an independent second rating. Does not touch primary_*, rating_status,
 * notes, or anything in `responses` -- it adds a column beside the first
 * judgement rather than revising it, which is what makes the pair usable for
 * an agreement coefficient.
 */
export async function submitSecondVerdict(
  audioId: string,
  verdict: AudioVerdict,
  raterId: string,
): Promise<void> {
  const { data, error } = await supabase
    .from('audio_recordings')
    .update({
      secondary_verdict: verdict,
      secondary_rating: verdict === 'correct' ? true : verdict === 'incorrect' ? false : null,
      secondary_rater_id: raterId,
      secondary_rated_at: new Date().toISOString(),
    })
    .eq('id', audioId)
    // A second rating is by definition the first one in its pass — the queue
    // only offers recordings where secondary_verdict is null. Guarding on that
    // stops two second-raters racing, which was last-write-wins as well.
    .is('secondary_verdict', null)
    .select('id');
  if (error) fail('Could not save the second rating', error);
  if (!data || data.length === 0) {
    throw new RatingConflictError(
      'Another researcher second-rated this recording while it was open. Nothing was overwritten — refresh the queue.',
    );
  }
}

/**
 * Manual OVERRIDE on top of submit_session()'s automatic random assignment
 * (migration 0008, reliability_subsample_rate()). Not the primary mechanism —
 * the baseline sample must stay unbiased by construction, so this exists for
 * legitimate one-off cases (forcing a specific recording into the double-
 * scored set), not for routinely curating which recordings get double-scored.
 */
export async function setReliabilitySubsample(audioId: string, value: boolean): Promise<void> {
  const { error } = await supabase.from('audio_recordings').update({ is_reliability_subsample: value }).eq('id', audioId);
  if (error) fail('Could not update the reliability-subsample flag', error);
}

// ---------------------------------------------------------------- retention

export type RetentionSummary = {
  /** Audio still stored (deleted_at is null). */
  liveRecordings: number;
  /** Live recordings whose scheduled_deletion_at has passed. */
  overdue: number;
  /** Live recordings due within the next 14 days. */
  dueSoon: number;
  /** Of those due within 14 days, how many still lack a primary verdict. */
  dueSoonUnrated: number;
  /** Of those due within 14 days, subsample recordings still lacking a second rating. */
  dueSoonMissingSecond: number;
  /** Audio already destroyed. */
  alreadyDeleted: number;
};

/**
 * Retention status for participant audio. Recordings have no expiry by
 * default (migration 0033); these counts cover any given a date deliberately.
 *
 * `dueSoonUnrated` and `dueSoonMissingSecond` are the numbers that actually
 * matter operationally. Deleting audio is the commitment; deleting audio that
 * was never rated is data lost permanently, because the rating is the only
 * thing that outlives the file. With the reliability subsample now requiring
 * two independent passes, BOTH have to finish before that date.
 */
export async function getRetentionSummary(): Promise<RetentionSummary> {
  const now = new Date();
  const soon = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000).toISOString();

  // PAGED. Unbounded, this silently truncated at 1000 rows and UNDER-reported
  // how much audio was approaching its destruction date — the one
  // number here whose failure is irreversible, since the rating is the only
  // thing that outlives the file.
  const rows: {
    scheduled_deletion_at: string | null;
    deleted_at: string | null;
    primary_verdict: string | null;
    secondary_verdict: string | null;
    is_reliability_subsample: boolean;
  }[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .from('audio_recordings')
      .select('scheduled_deletion_at, deleted_at, primary_verdict, secondary_verdict, is_reliability_subsample')
      .range(from, from + PAGE_SIZE - 1);
    if (error) fail('Could not load retention status', error);
    if (!data || data.length === 0) break;
    rows.push(...data);
    if (data.length < PAGE_SIZE) break;
  }
  const live = rows.filter((r) => r.deleted_at == null);
  const dueSoonRows = live.filter(
    (r) => r.scheduled_deletion_at != null && r.scheduled_deletion_at <= soon,
  );

  return {
    liveRecordings: live.length,
    overdue: live.filter(
      (r) => r.scheduled_deletion_at != null && new Date(r.scheduled_deletion_at) <= now,
    ).length,
    dueSoon: dueSoonRows.length,
    dueSoonUnrated: dueSoonRows.filter((r) => r.primary_verdict == null).length,
    dueSoonMissingSecond: dueSoonRows.filter(
      (r) => r.is_reliability_subsample && r.secondary_verdict == null,
    ).length,
    alreadyDeleted: rows.length - live.length,
  };
}

/** How many recordings are destroyed per call, to keep one click bounded. */
const DELETE_BATCH_SIZE = 100;

export type DeletionResult = { deleted: number; failed: number; remaining: number };

/**
 * Destroy the audio of every recording whose deletion date has passed.
 *
 * Goes through the Storage API (`storage.remove`), NOT by deleting
 * storage.objects rows: this project has already produced orphaned blobs that
 * way, and an orphaned blob is a file that a parent was told no longer exists.
 *
 * The audio_recordings ROW is kept and stamped with deleted_at. That is the
 * entire reason the table was split from `responses` in the first place -- the
 * rating, the latency and the item linkage are the research data, and they
 * survive the recording by design.
 *
 * Returns how many remain so the caller can show progress across batches.
 */
export async function deleteExpiredAudio(): Promise<DeletionResult> {
  const nowIso = new Date().toISOString();

  const { data, error } = await supabase
    .from('audio_recordings')
    .select('id, storage_path')
    .is('deleted_at', null)
    .not('scheduled_deletion_at', 'is', null)
    .lte('scheduled_deletion_at', nowIso)
    .order('scheduled_deletion_at', { ascending: true })
    .limit(DELETE_BATCH_SIZE);
  if (error) fail('Could not list expired recordings', error);

  const batch = data ?? [];
  if (batch.length === 0) return { deleted: 0, failed: 0, remaining: 0 };

  const { data: removed, error: removeErr } = await supabase.storage
    .from(AUDIO_BUCKET)
    .remove(batch.map((r) => r.storage_path));
  if (removeErr) fail('Could not delete the audio files', removeErr);

  // Only stamp rows whose file the Storage API confirmed it removed. A row
  // marked deleted while its file survives is the worst outcome here: it
  // reports a commitment as kept when it is not.
  const removedPaths = new Set((removed ?? []).map((o) => o.name));
  const confirmed = batch.filter((r) => removedPaths.has(r.storage_path));

  if (confirmed.length > 0) {
    const { error: stampErr } = await supabase
      .from('audio_recordings')
      .update({ deleted_at: nowIso })
      .in('id', confirmed.map((r) => r.id));
    if (stampErr) fail('Files were deleted but could not be marked as deleted', stampErr);
  }

  const { count, error: countErr } = await supabase
    .from('audio_recordings')
    .select('id', { count: 'exact', head: true })
    .is('deleted_at', null)
    .not('scheduled_deletion_at', 'is', null)
    .lte('scheduled_deletion_at', nowIso);
  if (countErr) fail('Could not recount expired recordings', countErr);

  return {
    deleted: confirmed.length,
    failed: batch.length - confirmed.length,
    remaining: count ?? 0,
  };
}

// ---------------------------------------------------------------- participants

export type ParticipantRow = {
  id: string;
  anonymizedCode: string;
  classGrade: number | null;
  /** Years is what the background-info flow actually collects (migration 0011).
   * `age_months` predates it and has never been written — don't surface it. */
  ageYears: number | null;
  gender: string | null;
  createdAt: string;
  sessionStatus: string | null;
  responseCount: number;
  /** Audio recordings this participant produced, and how many still need review. */
  recordingCount: number;
  recordingsPending: number;
  /** Recordings that uploaded as 0 bytes — silent files a rater cannot judge. */
  recordingsEmpty: number;
};

export async function listParticipants(): Promise<ParticipantRow[]> {
  // ONE request against participant_roster_v1 (migration 0029). This was four
  // chained queries that fetched every response id in the study and sent them
  // back as an `.in(...)` filter -- 3619 uuids, ~134 kB of URL, rejected with
  // HTTP 400 long before it reached the database. The counts are now computed
  // in SQL, so the request size is constant however many participants exist.
  const { data, error } = await supabase
    .from('participant_roster_v1')
    .select('*')
    .order('created_at', { ascending: false });
  if (error) fail('Could not load participants', error);

  return (data ?? []).map((p) => ({
    id: p.id,
    anonymizedCode: p.anonymized_code,
    classGrade: p.class_grade,
    ageYears: p.age_years,
    gender: p.gender,
    createdAt: p.created_at,
    sessionStatus: p.session_status,
    responseCount: p.response_count,
    recordingCount: p.recording_count,
    recordingsPending: p.recordings_pending,
    recordingsEmpty: p.recordings_empty,
  }));
}

export type ParticipantDeletionResult = {
  /** Audio objects the Storage API confirmed it removed. */
  audioDeleted: number;
  /** Rows were deleted but these files survived — they are now unreferenced. */
  audioFailed: number;
};

/**
 * Permanently delete one participant and everything derived from their session.
 *
 * Two steps, in this order and not the other way round. The RPC removes the
 * database rows and RETURNS the storage paths it just orphaned; only then are
 * the files removed. Deleting files first would, on a mid-way failure, leave
 * rows pointing at recordings that no longer exist — a participant who looks
 * intact until someone presses play. This way a mid-way failure leaves
 * unreferenced files instead, which are harmless and findable.
 *
 * Authorisation is enforced inside the RPC, not here: participants are
 * `authenticated` too, so nothing about the client's role is a guard.
 */
export async function deleteParticipant(participantId: string): Promise<ParticipantDeletionResult> {
  const { data, error } = await supabase.rpc('delete_participant_cascade', {
    p_participant_id: participantId,
  });
  if (error) fail('Could not delete this participant', error);

  const paths = data ?? [];
  if (paths.length === 0) return { audioDeleted: 0, audioFailed: 0 };

  const { data: removed, error: removeErr } = await supabase.storage.from(AUDIO_BUCKET).remove(paths);
  // The rows are already gone, so a storage failure must not read as "nothing
  // happened" — report it as surviving files rather than throwing it all away.
  if (removeErr) return { audioDeleted: 0, audioFailed: paths.length };

  const confirmed = (removed ?? []).length;
  return { audioDeleted: confirmed, audioFailed: paths.length - confirmed };
}

// ---------------------------------------------------------------- health

export type HealthSummary = {
  sessionsInProgress: number;
  sessionsCompleted: number;
  recordingsPending: number;
  recordingsRated: number;
  itemsMissingAudio: number;
  itemsActiveTotal: number;
};

export async function getHealthSummary(): Promise<HealthSummary> {
  const [
    { count: inProgress, error: e1 },
    { count: completed, error: e2 },
    { count: pending, error: e3 },
    { count: rated, error: e4 },
    { data: activeItems, error: e5 },
  ] = await Promise.all([
    supabase.from('sessions').select('id', { count: 'exact', head: true }).eq('status', 'in_progress'),
    supabase.from('sessions').select('id', { count: 'exact', head: true }).eq('status', 'completed'),
    supabase.from('audio_recordings').select('id', { count: 'exact', head: true }).eq('rating_status', 'pending'),
    supabase.from('audio_recordings').select('id', { count: 'exact', head: true }).eq('rating_status', 'rated'),
    supabase.from('items').select('instruction_audio_path, stimulus_audio_path').eq('active', true),
  ]);
  for (const e of [e1, e2, e3, e4, e5]) if (e) fail('Could not load the health summary', e);

  const itemsMissingAudio = (activeItems ?? []).filter(
    (i) => !i.instruction_audio_path && !i.stimulus_audio_path,
  ).length;

  return {
    sessionsInProgress: inProgress ?? 0,
    sessionsCompleted: completed ?? 0,
    recordingsPending: pending ?? 0,
    recordingsRated: rated ?? 0,
    itemsMissingAudio,
    itemsActiveTotal: activeItems?.length ?? 0,
  };
}

// ---------------------------------------------------------------- full raw-data export

const EXPORT_PAGE_SIZE = 1000; // PostgREST's default row cap per request.

/**
 * Every raw column collected about every participant, one row per response —
 * `full_export_v1` (migration 0011). Paginated because a real dataset can
 * exceed PostgREST's default 1000-row response cap; a plain `.select('*')`
 * would silently truncate rather than error.
 */
async function fetchFullExportRows(): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  for (let from = 0; ; from += EXPORT_PAGE_SIZE) {
    const { data, error } = await supabase
      .from('full_export_v1')
      .select('*')
      // A unique sort key: without one, pages can repeat or skip rows.
      .order('session_started_at')
      .order('item_code')
      .order('response_id')
      .range(from, from + EXPORT_PAGE_SIZE - 1);
    if (error) fail('Could not load the export data', error);
    if (!data || data.length === 0) break;
    rows.push(...(data as Record<string, unknown>[]));
    if (data.length < EXPORT_PAGE_SIZE) break;
  }
  return rows;
}

/**
 * Same shape as fetchFullExportRows, against `ml_ready_export_v1` (migration
 * 0031) instead — full_export_v1 plus `computed_correct` and
 * `audio_capture_ok`, the answer-key resolution a researcher would otherwise
 * have to reimplement per response_format (see the view's own doc comment for
 * why that is easy to get wrong silently rather than loudly).
 */
async function fetchMlReadyExportRows(): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  for (let from = 0; ; from += EXPORT_PAGE_SIZE) {
    const { data, error } = await supabase
      .from('ml_ready_export_v1')
      .select('*')
      // A unique sort key: without one, pages can repeat or skip rows.
      .order('session_started_at')
      .order('item_code')
      .order('response_id')
      .range(from, from + EXPORT_PAGE_SIZE - 1);
    if (error) fail('Could not load the ML-ready export data', error);
    if (!data || data.length === 0) break;
    rows.push(...(data as Record<string, unknown>[]));
    if (data.length < EXPORT_PAGE_SIZE) break;
  }
  return rows;
}

/**
 * Same file as downloadFullExportCsv, plus `computed_correct` and
 * `audio_capture_ok`. This is the file to hand to a model, not the raw one:
 * the raw export makes you re-derive which of three columns is the answer key
 * for a given row's response_format, and getting that wrong returns an
 * all-NULL or all-false column that looks like data rather than an error.
 */
export async function downloadMlReadyExportCsv(): Promise<number> {
  const rows = await fetchMlReadyExportRows();
  if (rows.length === 0) return 0;

  await Promise.all(
    rows.map(async (row) => {
      const path = row.audio_storage_path as string | null;
      row.audio_url = path
        ? await signedUrl(AUDIO_BUCKET, path, EXPORT_AUDIO_URL_EXPIRY_SECONDS).catch(() => null)
        : null;
    }),
  );

  triggerCsvDownload(rows, 'badsq-ml-ready-export');
  return rows.length;
}

function csvEscape(value: unknown): string {
  if (value === null || value === undefined) return '';
  const s = typeof value === 'boolean' ? (value ? 'true' : 'false') : String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * Lifetime of the playable audio links written into the CSV.
 *
 * Effectively no expiry: signed URLs must carry one, so this is ten years.
 * Recordings are kept indefinitely and may be revisited for research.
 *
 * PRIVACY NOTE: each link is a bearer token to a child's voice recording and
 * cannot be revoked without contacting Supabase support. Anyone holding the
 * CSV can play the audio until the link expires. `audio_storage_path` is
 * exported alongside, so a researcher can always regenerate a fresh link from
 * the admin panel -- treat exported files as sensitive material.
 */
const EXPORT_AUDIO_URL_EXPIRY_SECONDS = 60 * 60 * 24 * 365 * 10;

/**
 * Fetches the entire raw dataset and triggers a CSV file download in the
 * browser. No server-side export function exists (or is needed) — this is a
 * researcher-only, occasional, whole-table download, not a live feature.
 *
 * Each row with an audio response gets a real, playable `audio_url` column —
 * a CSV is text-only, so it can't embed the file itself, but a long-lived
 * signed URL lets a researcher actually open the recording from the sheet.
 */
export async function downloadFullExportCsv(): Promise<number> {
  const rows = await fetchFullExportRows();
  if (rows.length === 0) return 0;

  await Promise.all(
    rows.map(async (row) => {
      const path = row.audio_storage_path as string | null;
      row.audio_url = path
        ? await signedUrl(AUDIO_BUCKET, path, EXPORT_AUDIO_URL_EXPIRY_SECONDS).catch(() => null)
        : null;
    }),
  );

  triggerCsvDownload(rows, 'badsq-full-export');
  return rows.length;
}

/**
 * Serialize rows to CSV and hand them to the browser as a download.
 *
 * Headers come from the first row's keys — safe here because every row of a
 * given export originates from the same view, so the key set is identical
 * across rows.
 */
function triggerCsvDownload(rows: Record<string, unknown>[], filenamePrefix: string): void {
  const headers = Object.keys(rows[0]);
  const lines = [headers.join(',')];
  for (const row of rows) {
    lines.push(headers.map((h) => csvEscape(row[h])).join(','));
  }

  const blob = new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = `${filenamePrefix}-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * The subset of full_export_v1 the wide pivot actually reads.
 *
 * Deliberately NOT fetchFullExportRows(): that returns all 45 columns
 * including a ~500-character signed audio URL per recording. At a full study's
 * scale (1000 participants x 77 responses = 77,000 rows) pulling every column
 * into browser memory purely to read eight of them is a needless order of
 * magnitude, on the one machine in the system with the least memory to spare.
 */
async function fetchSummaryPivotRows(): Promise<Record<string, unknown>[]> {
  const columns = [
    'anonymized_code',
    'item_code',
    'response_format',
    'selected_option_key',
    'selected_option_text',
    'typed_value',
    'audio_review_verdict',
    'response_latency_from_first_ms',
  ].join(',');

  const rows: Record<string, unknown>[] = [];
  for (let from = 0; ; from += EXPORT_PAGE_SIZE) {
    const { data, error } = await supabase
      .from('full_export_v1')
      .select(columns)
      // A unique sort key: without one, pages can repeat or skip rows.
      .order('session_started_at')
      .order('item_code')
      .order('response_id')
      .range(from, from + EXPORT_PAGE_SIZE - 1);
    if (error) fail('Could not load the per-item answers', error);
    if (!data || data.length === 0) break;
    rows.push(...(data as unknown as Record<string, unknown>[]));
    if (data.length < EXPORT_PAGE_SIZE) break;
  }
  return rows;
}

/**
 * Natural sort for item codes: 4.1.2 must come before 4.1.10, which a plain
 * string compare gets wrong. Non-numeric segments (the SR criterion block)
 * sort after numeric ones so the criterion items land at the end, as
 * administered.
 */
function compareItemCodes(a: string, b: string): number {
  const pa = a.split('.');
  const pb = b.split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const sa = pa[i];
    const sb = pb[i];
    if (sa === undefined) return -1;
    if (sb === undefined) return 1;
    const na = Number(sa);
    const nb = Number(sb);
    const aNum = !Number.isNaN(na);
    const bNum = !Number.isNaN(nb);
    if (aNum && bNum) {
      if (na !== nb) return na - nb;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1; // numeric domains before the lettered SR block
    } else if (sa !== sb) {
      return sa < sb ? -1 : 1;
    }
  }
  return 0;
}

/** Column-name-safe form of an item code: `4.1.10` -> `q_4_1_10`. */
function itemColumnStem(itemCode: string): string {
  return `q_${itemCode.replace(/[^A-Za-z0-9]+/g, '_')}`;
}

const CHOICE_FORMATS = new Set([
  'MCQ_TAP',
  'BINARY_TAP',
  'TRI_TAP',
  'LIKERT_5',
  'FLASH_JUDGMENT',
]);

/**
 * Per-participant summary export — one row per participant, WIDE.
 *
 * Two halves joined on anonymized_code:
 *
 *   1. participant_summary_v1 — demographics, consent answers, session
 *      duration, audio verdict tallies, and per-subdomain answered/mean
 *      latency/replay aggregates.
 *
 *   2. a client-side pivot of full_export_v1 — for EVERY item, what the
 *      participant actually chose, the human-readable text of that choice,
 *      the researcher's audio verdict where there is one, and the latency.
 *
 * The pivot is built here rather than as more hardcoded view columns because
 * the item bank is editable: adding or retiring an item changes the columns
 * automatically instead of needing a migration, and the file always describes
 * the data it actually contains.
 *
 * Per item, up to four columns:
 *   <stem>_ans      the raw answer  (option key, or the typed digits/letters)
 *   <stem>_text     the option text the participant saw   (choice formats only)
 *   <stem>_verdict  correct/incorrect/unclear             (audio items only)
 *   <stem>_lat_ms   response_latency_from_first_ms
 *
 * Latency is the from-FIRST anchor, matching what participant_summary_v1's
 * per-subdomain means already use, so the two halves of the file agree.
 */
export async function downloadParticipantSummaryCsv(): Promise<number> {
  const summaryRows: Record<string, unknown>[] = [];
  for (let from = 0; ; from += EXPORT_PAGE_SIZE) {
    const { data, error } = await supabase
      .from('participant_summary_v1')
      .select('*')
      // A unique sort key: without one, pages can repeat or skip rows.
      .order('session_started_at')
      .order('anonymized_code')
      .range(from, from + EXPORT_PAGE_SIZE - 1);
    if (error) fail('Could not load the participant summary', error);
    if (!data || data.length === 0) break;
    summaryRows.push(...(data as Record<string, unknown>[]));
    if (data.length < EXPORT_PAGE_SIZE) break;
  }
  if (summaryRows.length === 0) return 0;

  const responseRows = await fetchSummaryPivotRows();

  // Item catalogue, derived from the data itself.
  const formatByCode = new Map<string, string>();
  for (const r of responseRows) {
    const code = r.item_code as string | null;
    if (code && !formatByCode.has(code)) {
      formatByCode.set(code, (r.response_format as string) ?? '');
    }
  }
  const itemCodes = [...formatByCode.keys()].sort(compareItemCodes);

  // Per participant, per item.
  const byParticipant = new Map<string, Map<string, Record<string, unknown>>>();
  for (const r of responseRows) {
    const code = r.anonymized_code as string | null;
    const item = r.item_code as string | null;
    if (!code || !item) continue;
    let forOne = byParticipant.get(code);
    if (!forOne) {
      forOne = new Map();
      byParticipant.set(code, forOne);
    }
    forOne.set(item, r);
  }

  const wide = summaryRows.map((summary) => {
    const code = summary.anonymized_code as string;
    const answers = byParticipant.get(code);
    const out: Record<string, unknown> = { ...summary };

    for (const itemCode of itemCodes) {
      const stem = itemColumnStem(itemCode);
      const format = formatByCode.get(itemCode) ?? '';
      const r = answers?.get(itemCode);

      // Columns are emitted for every participant whether or not they answered,
      // so the header is identical across exports and a missing answer reads as
      // an empty cell rather than a shifted column.
      out[`${stem}_ans`] = r ? (r.selected_option_key ?? r.typed_value ?? null) : null;
      if (CHOICE_FORMATS.has(format)) {
        out[`${stem}_text`] = r ? (r.selected_option_text ?? null) : null;
      }
      if (format === 'AUDIO_RECORD') {
        out[`${stem}_verdict`] = r ? (r.audio_review_verdict ?? null) : null;
      }
      out[`${stem}_lat_ms`] = r ? (r.response_latency_from_first_ms ?? null) : null;
    }
    return out;
  });

  triggerCsvDownload(wide, 'badsq-participant-summary');
  return wide.length;
}
