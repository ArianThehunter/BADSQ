-- 0033: participant audio has no expiry.
--
-- Recordings are kept because the research team may need to revisit them.
-- Removes the 90-day default from 0027 and clears the dates it set. No audio
-- file, rating or response is touched, and the cleared dates remain derivable
-- as uploaded_at + 90 days.
--
-- Both columns stay: a deletion date can still be set on a recording
-- deliberately, and the admin panel acts only on recordings that have one.
alter table audio_recordings
  alter column scheduled_deletion_at drop default;

update audio_recordings
set scheduled_deletion_at = null
where scheduled_deletion_at is not null
  and deleted_at is null;

comment on column audio_recordings.scheduled_deletion_at is
  'Optional date after which this recording may be destroyed from the admin '
  'panel. NULL (the default) means no expiry: the audio is kept.';
