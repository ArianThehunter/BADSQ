-- 0029: move the admin panel's joins into Postgres.
--
-- WHY
-- The Participants roster and the Rating Queue both broke in the field at 47
-- participants, with "Bad Request" and an HTTP 400. Neither was a permissions
-- or data problem: both screens performed their joins IN THE BROWSER, by
-- selecting a set of ids and sending them back as a PostgREST `.in(...)`
-- filter. PostgREST puts those in the URL.
--
--   listParticipants() -> .in('response_id', <3619 uuids>)  ~134 kB of URL
--   listRecordings()   -> .in('id',          <799 uuids>)   ~30 kB of URL
--
-- The server rejects the request long before it reaches the database. This
-- degrades linearly with the number of participants and had been quietly
-- getting worse since collection began: 13 participants was already 1001 ids.
-- There is no client-side tuning that fixes it -- the ids must stop travelling
-- over the wire at all.
--
-- These two views do the joins where the data already is. Each screen becomes
-- ONE request with a constant-size URL, independent of how many participants
-- exist.
--
-- security_invoker stays ON for both, for the same reason it is on for
-- full_export_v1: without it the view runs as its creator and every
-- authenticated session -- including a participant's own anonymous one --
-- could read every participant's data. RLS on the base tables is what makes
-- these researcher-only, and security_invoker is what preserves it.

-- ============================================================================
-- rating_queue_v1 -- one row per audio recording, with everything a rater needs
-- ============================================================================
-- Replaces a four-query chain (recordings -> responses -> items + sessions ->
-- participants). file_size_bytes is exposed deliberately: 0-byte recordings
-- reached the queue as silent, unplayable files, and a rater should be able to
-- see that the file is empty rather than concluding their speakers are broken.
drop view if exists rating_queue_v1;

create view rating_queue_v1
with (security_invoker = true) as
select
  ar.id                        as audio_id,
  ar.response_id,
  ar.storage_path,
  ar.mime_type,
  ar.duration_ms,
  ar.file_size_bytes,
  ar.rating_status,
  ar.is_reliability_subsample,
  ar.notes,
  ar.primary_rating,
  ar.primary_verdict,
  ar.secondary_verdict,
  ar.primary_rater_id,
  ar.secondary_rater_id,
  ar.uploaded_at,

  i.item_code,
  i.stimulus_text,
  i.correct_answer,
  i.domain,
  i.subdomain,

  s.participant_id,
  p.anonymized_code,
  p.class_grade
from audio_recordings ar
join responses  r on r.id = ar.response_id
join items      i on i.id = r.item_id
join sessions   s on s.id = r.session_id
left join participants p on p.id = s.participant_id;

comment on view rating_queue_v1 is
  'One row per audio recording with its item, participant and rating state. '
  'Backs the Rating Queue and the per-participant recordings panel in one '
  'request, so neither has to ship uuid lists through the URL.';

-- ============================================================================
-- participant_roster_v1 -- one row per participant, with counts
-- ============================================================================
drop view if exists participant_roster_v1;

create view participant_roster_v1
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
  -- Surfaced so a researcher can see at a glance that a session carries a
  -- recording with no audio in it, rather than discovering it at rating time.
  (select count(*) from audio_recordings ar
     join responses r4 on r4.id = ar.response_id
    where r4.session_id = s.id and coalesce(ar.file_size_bytes, 0) = 0)   as recordings_empty
from participants p
left join sessions s on s.participant_id = p.id;

comment on view participant_roster_v1 is
  'One row per participant with response and recording counts computed in '
  'SQL. Replaces a four-query client-side join that exceeded the request URL '
  'limit once enough participants existed.';

-- ============================================================================
-- Indexes the two views lean on
-- ============================================================================
-- responses(session_id) and audio_recordings(response_id) carry the per-session
-- counts; without them each roster row is a sequential scan of responses.
create index if not exists idx_responses_session_id on responses(session_id);
create index if not exists idx_audio_recordings_response_id on audio_recordings(response_id);
create index if not exists idx_responses_item_id on responses(item_id);
