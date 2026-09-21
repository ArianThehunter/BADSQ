/**
 * RatingQueue — researcher review of participant AUDIO_RECORD responses.
 *
 * WHAT A RATING HERE DOES (and does not do): the Correct/Incorrect judgment is
 * written to `audio_recordings.primary_rating` only. It never sets
 * `responses.is_correct`, which stays NULL for every response of every format
 * (migration 0012) — the tool does not grade participants. This judgment
 * exists as a researcher's own reference value, exported alongside a playable
 * URL in the full CSV (`full_export_v1.audio_marked_correct`). See
 * submitPrimaryRating()'s doc comment for the 0010 -> 0013 history.
 *
 * Rewritten from a seven-column table to filtered cards: this screen is used
 * to work through a backlog one recording at a time, so it shows real
 * progress and lets a reviewer take one subdomain at a time (rating all of
 * 2.6 in a row is faster and more consistent than jumping between task
 * types).
 *
 * Default fetch is PENDING ONLY, not "every recording ever collected" — see
 * the doc comment on `load` below for why that distinction matters once the
 * study is in the thousands of recordings rather than hundreds.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ResearcherProfile } from '../lib/supabaseClient';
import {
  listRecordings,
  listSecondRatingQueue,
  getRatingQueueCounts,
  getAudioSubdomains,
  type RatingQueueRow,
  type RatingQueueCounts,
} from '../lib/adminData';
import RecordingCard from './RecordingCard';

export default function RatingQueue({ profile }: { profile: ResearcherProfile }) {
  const [rows, setRows] = useState<RatingQueueRow[] | null>(null);
  const [counts, setCounts] = useState<RatingQueueCounts | null>(null);
  const [subdomains, setSubdomains] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [showReviewed, setShowReviewed] = useState(false);
  const [subdomain, setSubdomain] = useState<string>('all');
  const [tab, setTab] = useState<'primary' | 'second'>('primary');
  const [secondRows, setSecondRows] = useState<RatingQueueRow[] | null>(null);

  /**
   * `rows` is scoped to `showReviewed`, NOT "everything ever collected".
   *
   * The previous version fetched every recording in the study on every load
   * so the header counts and the "show reviewed" toggle both had the full
   * picture in memory already. That is the wrong invariant for a dataset that
   * only grows: the payload was bounded by the study's all-time total rather
   * than by outstanding work, and it was re-fetched on every window focus.
   * Header counts now come from getRatingQueueCounts() (a row count, not a row
   * payload); the default fetch is pending-only, so its size tracks the
   * backlog the team actually has to clear rather than history. Turning
   * "show reviewed" on is the one path that intentionally pulls more, and
   * listRecordings already pages arbitrarily large results when it does.
   */
  const load = useCallback(async () => {
    try {
      const [all, second, c, subs] = await Promise.all([
        listRecordings({ includeRated: showReviewed }),
        listSecondRatingQueue(profile.id),
        getRatingQueueCounts(),
        getAudioSubdomains(),
      ]);
      setRows(all);
      setSecondRows(second);
      setCounts(c);
      setSubdomains(subs);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [profile.id, showReviewed]);

  useEffect(() => {
    // (oxlint flags this as react/set-state-in-effect; not applicable — load()'s
    // setState calls run after an await, on mount, not synchronously as part of
    // the effect body. Same accepted pattern as AuthGate.tsx's resolve().)
    void load();
  }, [load]);

  // Two researchers work this queue at once, and it was previously fetched only
  // on mount — so a rater who left the tab for an hour came back to an
  // authoritative-looking list that was an hour stale, and would re-rate work
  // their colleague had already done. Refetching on focus is the cheapest
  // approximation of a shared view; the conditional writes in adminData are
  // what make the remaining overlap safe rather than silent.
  useEffect(() => {
    const onFocus = () => void load();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [load]);

  const visible = useMemo(
    () =>
      (rows ?? []).filter((r) => {
        if (!showReviewed && r.verdict != null) return false;
        if (subdomain !== 'all' && r.subdomain !== subdomain) return false;
        return true;
      }),
    [rows, showReviewed, subdomain],
  );

  if (!profile.can_rate) {
    return (
      <div className="notice notice-warn">
        Your account is not marked <code>can_rate</code>. Ask a project administrator to grant rating permission
        in the <code>researchers</code> table.
      </div>
    );
  }

  return (
    <div>
      <div className="row-between">
        <h2>Rating queue</h2>
        {counts && (
          <p className="small muted">
            <strong>{counts.pending}</strong> to review · {counts.reviewed} done
            {counts.unclear > 0 && ` (${counts.unclear} unclear)`}
          </p>
        )}
      </div>

      <div className="notice">
        <p className="small" style={{ margin: 0 }}>
          Listen to each recording and mark whether the participant's spoken answer was correct, or{' '}
          <strong>unclear</strong> if the audio can't be judged. This is your own reference judgment — it is saved
          with the recording's URL in the full CSV export and never scores the participant automatically. You can
          change a verdict later; the most recent one is what's stored.
        </p>
      </div>

      {error && <div className="notice notice-error">{error}</div>}

      <div className="filters">
        <label className="small">
          Pass{' '}
          <select value={tab} onChange={(e) => setTab(e.target.value as 'primary' | 'second')}>
            <option value="primary">My rating</option>
            <option value="second">
              Second rating{secondRows ? ` (${secondRows.length} waiting)` : ''}
            </option>
          </select>
        </label>
      </div>

      {tab === 'second' ? (
        <>
          <div className="notice">
            <p className="small" style={{ margin: 0 }}>
              These are reliability-subsample recordings already rated by <strong>someone else</strong>. Rate them
              independently: their verdict, their notes and the participant's code are hidden on purpose, because a
              second rating that can see the first one measures agreement with a colleague rather than agreement
              about the audio. Recordings you rated yourself never appear here.
            </p>
          </div>
          {secondRows === null ? (
            <p className="muted">Loading…</p>
          ) : secondRows.length === 0 ? (
            <p className="muted">
              Nothing waiting for a second rating. Recordings appear here once another researcher has rated a
              recording that was flagged for double-rating.
            </p>
          ) : (
            <div className="rec-list">
              {secondRows.map((row) => (
                <RecordingCard
                  key={row.audioId}
                  row={row}
                  canRate={profile.can_rate}
                  raterId={profile.id}
                  onChanged={load}
                  showParticipant={false}
                  mode="second"
                />
              ))}
            </div>
          )}
        </>
      ) : (
      <>
      <div className="filters">
        <label className="small">
          Task{' '}
          <select value={subdomain} onChange={(e) => setSubdomain(e.target.value)}>
            <option value="all">All tasks</option>
            {subdomains.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
        <label className="small">
          <input type="checkbox" checked={showReviewed} onChange={(e) => setShowReviewed(e.target.checked)} />{' '}
          Show recordings I've already reviewed
        </label>
      </div>

      {rows === null || counts === null ? (
        <p className="muted">Loading…</p>
      ) : visible.length === 0 ? (
        <p className="muted">
          {counts.pending + counts.reviewed === 0
            ? 'No audio recordings have been submitted yet.'
            : counts.pending === 0
              ? 'All recordings have been reviewed. ✓'
              : 'Nothing matches these filters.'}
        </p>
      ) : (
        <div className="rec-list">
          {visible.map((row) => (
            <RecordingCard
              key={row.audioId}
              row={row}
              canRate={profile.can_rate}
              raterId={profile.id}
              onChanged={load}
            />
          ))}
        </div>
      )}
      </>
      )}
    </div>
  );
}
