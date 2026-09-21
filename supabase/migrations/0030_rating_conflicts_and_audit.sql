-- 0030: make concurrent rating safe, and make a lost rating detectable.
--
-- WHY
-- Two researchers now work the rating queue at the same time. Both load the
-- identical list, ordered by uploaded_at, with no claim, no lock and no
-- refresh, so both naturally start at the top -- duplicated effort is the
-- default rather than the edge case. And every verdict write was an
-- unconditional last-write-wins UPDATE:
--
--   update audio_recordings set primary_verdict = ..., primary_rater_id = ...
--   where id = <id>;
--
-- Rater B, whose queue predates rater A's write, silently overwrote A's verdict
-- AND A's authorship. No error, no conflict, no trace -- primary_rated_at was
-- overwritten too, so afterwards nothing recorded that a first judgement had
-- ever existed. The UI even tells raters "you can change a verdict later", so
-- deliberate self-correction and accidental cross-researcher clobbering were
-- the same operation and could not be told apart.
--
-- THE RELIABILITY RISK THIS CREATES
-- The second-rating queue excludes recordings where primary_rater_id = me, and
-- that is evaluated at QUERY time. If B overwrites A's primary verdict, then
-- primary_rater_id becomes B and the recording becomes eligible for A as
-- SECOND rater. A then "independently" second-rates a recording they had
-- already judged. The audio_recordings_distinct_raters CHECK passes, because it
-- only compares the two rater ids and cannot know that one replaced the other.
-- The agreement coefficient would then be computed on a contaminated pair with
-- nothing in the schema able to detect it.
--
-- WHAT THIS MIGRATION DOES
-- Conflict PREVENTION lives in the client, as a conditional update (the write
-- only applies if the verdict is still what the rater was shown). That is
-- necessary but not sufficient: it makes a clobber fail loudly instead of
-- silently, but it cannot reconstruct one that already happened. This table is
-- the part that makes the history real.

create table if not exists audio_rating_events (
  id          bigserial primary key,
  audio_id    uuid not null references audio_recordings(id) on delete cascade,
  rater_id    uuid references researchers(id),
  pass        text not null check (pass in ('primary','secondary')),
  old_verdict text,
  new_verdict text,
  changed_at  timestamptz not null default now()
);

comment on table audio_rating_events is
  'Append-only history of every verdict change on audio_recordings. Written '
  'only by the trigger below, never by application code. A row whose '
  'old_verdict is non-null records a verdict that was REPLACED -- which is how '
  'an overwritten judgement becomes visible after the fact.';

create index if not exists idx_audio_rating_events_audio on audio_rating_events(audio_id, changed_at);

-- ============================================================================
-- The trigger
-- ============================================================================
-- SECURITY DEFINER so the insert succeeds regardless of the caller's own
-- privileges, and search_path pinned so a caller cannot shadow the target
-- table. There is deliberately NO insert/update/delete policy on
-- audio_rating_events, so this trigger is the only thing that can write to it
-- and no client can forge or erase history.
create or replace function log_audio_rating_event() returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.primary_verdict is distinct from old.primary_verdict then
    insert into audio_rating_events (audio_id, rater_id, pass, old_verdict, new_verdict)
    values (new.id, new.primary_rater_id, 'primary', old.primary_verdict, new.primary_verdict);
  end if;

  if new.secondary_verdict is distinct from old.secondary_verdict then
    insert into audio_rating_events (audio_id, rater_id, pass, old_verdict, new_verdict)
    values (new.id, new.secondary_rater_id, 'secondary', old.secondary_verdict, new.secondary_verdict);
  end if;

  return new;
end;
$$;

drop trigger if exists trg_log_audio_rating_event on audio_recordings;
create trigger trg_log_audio_rating_event
after update on audio_recordings
for each row
execute function log_audio_rating_event();

-- ============================================================================
-- RLS: researchers may read the history; nobody may write it
-- ============================================================================
alter table audio_rating_events enable row level security;

drop policy if exists rating_events_select_researcher on audio_rating_events;
create policy rating_events_select_researcher on audio_rating_events
  for select to authenticated
  using (is_researcher());

-- ============================================================================
-- A view that surfaces the thing worth alarming on
-- ============================================================================
-- Any row with a non-null old_verdict is a judgement that was replaced. Most
-- will be legitimate self-corrections; the ones where the replacing rater
-- differs from the replaced one are the cross-researcher clobbers.
drop view if exists rating_overwrites_v1;

create view rating_overwrites_v1
with (security_invoker = true) as
select
  e.audio_id,
  e.pass,
  e.old_verdict,
  e.new_verdict,
  e.rater_id as replaced_by,
  e.changed_at,
  ar.storage_path
from audio_rating_events e
join audio_recordings ar on ar.id = e.audio_id
where e.old_verdict is not null
order by e.changed_at desc;

comment on view rating_overwrites_v1 is
  'Every verdict that replaced an earlier one. Review before computing any '
  'agreement coefficient.';
