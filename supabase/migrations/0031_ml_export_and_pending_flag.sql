-- 0031: an ML-ready correctness column, and a recording-validity flag that
-- matches what the client actually enforces.
--
-- ============================================================================
-- 1. participant_roster_v1.recordings_empty — was too narrow
-- ============================================================================
-- Migration 0029 flagged only file_size_bytes = 0. The client's own floor
-- (MIN_RECORDING_BYTES, src/lib/media.ts) is 800, calibrated against the real
-- distribution: a WebM/Opus container with zero audio frames lands at 0, 110,
-- 310 or 644 bytes, and the smallest file in the dataset that carries actual
-- speech is 1262. A rater found one of these (644 bytes) by ear on 2026-09-18,
-- correctly marked it unclear, but the roster gave no visual signal it existed.
--
-- The threshold is repeated here as a literal because SQL cannot import a
-- TypeScript constant. IF MIN_RECORDING_BYTES CHANGES IN src/lib/media.ts,
-- CHANGE THE 800 BELOW TO MATCH.
create or replace view participant_roster_v1
with (security_invoker = true) as
select
  p.id,
  p.anonymized_code,
  p.class_grade,
  p.age_years,
  p.gender,
  p.home_area,
  p.created_at,
  s.id      as session_id,
  s.status  as session_status,
  (select count(*) from responses r where r.session_id = s.id)          as response_count,
  (select count(*) from audio_recordings ar
     join responses r2 on r2.id = ar.response_id
    where r2.session_id = s.id)                                          as recording_count,
  (select count(*) from audio_recordings ar
     join responses r3 on r3.id = ar.response_id
    where r3.session_id = s.id and ar.rating_status = 'pending')         as recordings_pending,
  (select count(*) from audio_recordings ar
     join responses r4 on r4.id = ar.response_id
    where r4.session_id = s.id and coalesce(ar.file_size_bytes, 0) < 800) as recordings_empty
from participants p
left join sessions s on s.participant_id = p.id;

comment on view participant_roster_v1 is
  'One row per participant with response and recording counts computed in SQL. '
  'recordings_empty uses the 800-byte floor also enforced client-side -- keep '
  'both in sync if MIN_RECORDING_BYTES changes.';

-- ============================================================================
-- 2. ml_ready_export_v1 — full_export_v1 plus one honest correctness column
-- ============================================================================
-- WHY THIS EXISTS
-- full_export_v1 carries the answer key in two places depending on FORMAT --
-- items.correct_answer for typed/spoken formats, item_options.is_correct for
-- choice formats -- and a human verdict for audio in a THIRD place
-- (audio_recordings.primary_verdict). A researcher deriving "was this correct"
-- for an ML pipeline has to know which column applies to which
-- response_format, and getting it wrong doesn't error -- it silently returns
-- an all-NULL or all-false column that LOOKS like data.
--
-- One example found while auditing this export: `is_scored` is NOT the same
-- set as "has a computable correct answer". Domains 1, 2 and 5's formally
-- scored items (is_scored = true) have one. But four more item types --
-- 2.2 Pseudoword Judgment, 2.5 Onset/Coda Matching, 3.1 Rhyme Judgment, 4.1
-- Spelling MCQ, 4.2 Flash Judgment -- carry is_scored = false yet ALSO have a
-- full, populated correct_option_key for every row (1504 of 3619 responses at
-- the time of writing, 41.5% of the current dataset). A pipeline that filters
-- on is_scored to decide what has ground truth silently discards those. Only
-- 3.2 Confusion Self-report and the six criterion items are genuinely
-- label-less, because self-report has no "correct" answer by construction.
--
-- computed_correct resolves the right column for the row's own format, so
-- this question only has to be answered once, here, rather than once per
-- researcher per analysis:
--   * AUDIO_RECORD            -> audio_recordings.primary_verdict
--                                ('correct'/'incorrect' -> true/false,
--                                 'unclear' or unrated -> null)
--   * has a correct_option_key -> selected_option_key = correct_option_key
--   * has a correct_answer     -> typed_value = correct_answer
--   * neither (3.2, criterion) -> null, by construction, not a defect
--
-- audio_capture_ok flags whether the file could physically contain speech,
-- using the SAME 800-byte floor as recordings_empty above. 28 of 799
-- recordings are below it and still unrated at the time of writing; every one
-- of them will read as null under computed_correct (audio_recordings never
-- received a verdict), but a naive query might instead join on duration_ms,
-- which looks populated and plausible for these rows -- this column exists so
-- "no usable audio" doesn't have to be rediscovered by staring at file sizes.
--
-- security_invoker for the same reason as every other export view: without it,
-- the view runs as its creator and any authenticated session -- including a
-- participant's own -- could read every participant's data.
create view ml_ready_export_v1
with (security_invoker = true) as
select
  f.*,
  case
    when f.response_format = 'AUDIO_RECORD' then
      case f.audio_review_verdict
        when 'correct'   then true
        when 'incorrect' then false
        else null  -- 'unclear', or not yet rated
      end
    when f.correct_option_key is not null then f.selected_option_key = f.correct_option_key
    when f.correct_answer is not null     then f.typed_value = f.correct_answer
    else null  -- 3.2 Confusion Self-report and the criterion block: no ground truth exists
  end as computed_correct,
  case
    when f.response_format = 'AUDIO_RECORD'
      then coalesce(ar.file_size_bytes, 0) >= 800
    else null  -- not an audio item; the question doesn't apply
  end as audio_capture_ok
from full_export_v1 f
left join audio_recordings ar on ar.response_id = f.response_id;

comment on view ml_ready_export_v1 is
  'full_export_v1 plus computed_correct (the right answer-key column resolved '
  'per response_format, including the human audio verdict) and '
  'audio_capture_ok (whether the recording clears the 800-byte floor that '
  'distinguishes real speech from an empty container). Prefer this view over '
  'full_export_v1 for any analysis that needs a correctness label.';
