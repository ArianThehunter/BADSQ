/**
 * HealthView — at-a-glance operational status.
 *
 * Deliberately just counts, not a dashboard library chart: this project has
 * no analytics/telemetry dependency and isn't adding one for an internal
 * five-number summary.
 */

import { useEffect, useState } from 'react';
import {
  getHealthSummary,
  getRetentionSummary,
  deleteExpiredAudio,
  downloadFullExportCsv,
  downloadParticipantSummaryCsv,
  downloadMlReadyExportCsv,
  type HealthSummary,
  type RetentionSummary,
} from '../lib/adminData';

function Stat({ label, value, warn }: { label: string; value: number; warn?: boolean }) {
  return (
    <div className={warn && value > 0 ? 'notice notice-warn' : 'notice'}>
      <div style={{ fontSize: '1.75rem', fontWeight: 700 }}>{value}</div>
      <div className="small muted">{label}</div>
    </div>
  );
}

export default function HealthView() {
  const [summary, setSummary] = useState<HealthSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportMessage, setExportMessage] = useState<string | null>(null);
  const [retention, setRetention] = useState<RetentionSummary | null>(null);
  const [purging, setPurging] = useState(false);
  const [purgeMessage, setPurgeMessage] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    getHealthSummary()
      .then((data) => {
        if (!cancelled) setSummary(data);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    getRetentionSummary()
      .then((data) => {
        if (!cancelled) setRetention(data);
      })
      .catch(() => {
        // Retention is supplementary; a failure here must not blank the page.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function handlePurge() {
    setPurging(true);
    setPurgeMessage(null);
    try {
      const result = await deleteExpiredAudio();
      setPurgeMessage(
        result.deleted === 0 && result.failed === 0
          ? 'Nothing is past its deletion date.'
          : `Destroyed ${result.deleted} recording(s).` +
              (result.failed > 0 ? ` ${result.failed} could not be removed and were left marked as still stored.` : '') +
              (result.remaining > 0 ? ` ${result.remaining} still overdue — run again.` : ''),
      );
      setRetention(await getRetentionSummary());
    } catch (err) {
      setPurgeMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setPurging(false);
    }
  }

  async function handleExport() {
    setExporting(true);
    setExportMessage(null);
    try {
      const count = await downloadFullExportCsv();
      setExportMessage(
        count === 0
          ? 'No responses exist yet — nothing to export.'
          : `Downloaded ${count} response row(s) as CSV.`,
      );
    } catch (err) {
      setExportMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setExporting(false);
    }
  }

  async function handleMlExport() {
    setExporting(true);
    setExportMessage(null);
    try {
      const count = await downloadMlReadyExportCsv();
      setExportMessage(
        count === 0
          ? 'No responses exist yet — nothing to export.'
          : `Downloaded ${count} response row(s) as CSV.`,
      );
    } catch (err) {
      setExportMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setExporting(false);
    }
  }

  async function handleSummaryExport() {
    setExporting(true);
    setExportMessage(null);
    try {
      const count = await downloadParticipantSummaryCsv();
      setExportMessage(
        count === 0
          ? 'No completed sessions yet — nothing to summarise.'
          : `Downloaded ${count} participant row(s) as CSV.`,
      );
    } catch (err) {
      setExportMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setExporting(false);
    }
  }

  if (error) return <div className="notice notice-error">{error}</div>;
  if (!summary) return <p className="muted">Loading…</p>;

  return (
    <div>
      <h2>Health</h2>
      <div className="grid-2">
        <Stat label="Sessions in progress" value={summary.sessionsInProgress} />
        <Stat label="Sessions completed" value={summary.sessionsCompleted} />
        <Stat label="Recordings pending rating" value={summary.recordingsPending} />
        <Stat label="Recordings rated" value={summary.recordingsRated} />
        <Stat
          label="Active items with NO instruction or stimulus audio"
          value={summary.itemsMissingAudio}
          warn
        />
        <Stat label="Active items total" value={summary.itemsActiveTotal} />
      </div>
      {summary.itemsMissingAudio > 0 && (
        <p className="muted small">
          An active item with no audio at all will unlock immediately for a participant instead of
          waiting for playback (see PHASE_2_REPORT.md deviation 1) — this is a real screening
          instrument, so every active item should carry real audio before use with actual
          participants.
        </p>
      )}

      {retention && (
        <div
          className={retention.overdue > 0 ? 'notice notice-warn' : 'notice'}
          style={{ marginTop: '1.5rem' }}
        >
          <h3 style={{ marginTop: 0 }}>Audio retention</h3>
          <p className="muted small">
            Participant recordings are destroyed <strong>90 days after upload</strong>. The rating, the latency
            and the item linkage are kept forever — only the audio itself goes.
          </p>

          <div className="grid-2">
            <Stat label="Recordings still stored" value={retention.liveRecordings} />
            <Stat label="Past their deletion date" value={retention.overdue} warn />
            <Stat label="Due within 14 days" value={retention.dueSoon} />
            <Stat label="Audio already destroyed" value={retention.alreadyDeleted} />
          </div>

          {(retention.dueSoonUnrated > 0 || retention.dueSoonMissingSecond > 0) && (
            <div className="notice notice-warn" style={{ marginTop: '0.75rem' }}>
              <p className="small" style={{ margin: 0 }}>
                <strong>Rate these before they are deleted.</strong>{' '}
                {retention.dueSoonUnrated > 0 && (
                  <>
                    {retention.dueSoonUnrated} recording(s) due within 14 days have <strong>no verdict yet</strong>.
                  </>
                )}{' '}
                {retention.dueSoonMissingSecond > 0 && (
                  <>
                    {retention.dueSoonMissingSecond} reliability-subsample recording(s) due within 14 days are still
                    missing their <strong>second rating</strong>.
                  </>
                )}{' '}
                Once the audio is gone the verdict cannot be recovered — it is the only thing that outlives the file.
              </p>
            </div>
          )}

          <div style={{ marginTop: '0.75rem' }}>
            <button type="button" disabled={purging || retention.overdue === 0} onClick={() => void handlePurge()}>
              {purging ? 'Destroying…' : `Destroy ${retention.overdue} expired recording(s)`}
            </button>
            {purgeMessage && (
              <p className="small" style={{ marginTop: '0.5rem' }}>
                {purgeMessage}
              </p>
            )}
            <p className="muted small" style={{ marginTop: '0.5rem', marginBottom: 0 }}>
              This is a manual step, run here rather than automatically: deleting a child&apos;s voice recording is
              not something that should happen without someone choosing to do it. It removes the file through
              Storage and records when that happened. Nothing is scheduled to run on its own, so it has to be done
              — put it in the project calendar.
            </p>
          </div>
        </div>
      )}

      <div className="notice" style={{ marginTop: '1.5rem' }}>
        <h3 style={{ marginTop: 0 }}>Exports</h3>
        <p className="muted small">
          Three files over the same underlying data. Take the ML-ready file for modelling, the
          plain response-level file only if you need the untouched raw columns, and the
          participant-level file for charts and comparing children.
        </p>

        <h4 style={{ marginBottom: '0.25rem' }}>1. Response level, ML-ready — one row per answer</h4>
        <p className="muted small">
          Everything in the plain response-level export below, plus two columns worth using
          instead of re-deriving them yourself:
        </p>
        <ul className="small muted" style={{ marginTop: '0.25rem' }}>
          <li>
            <code>computed_correct</code> — the right answer-key column resolved for that row's own
            format. The answer key lives in three different places depending on format
            (<code>correct_option_key</code> for choice formats, <code>correct_answer</code> for
            typed/spoken ones, a rater's <code>audio_review_verdict</code> for recordings), and{' '}
            <code>is_scored</code> is <strong>not</strong> a reliable filter for "has a correct
            answer" — several formally-unscored item types (pseudoword/rhyme judgment, spelling
            MCQ, flash judgment) carry a full answer key despite <code>is_scored = false</code>.
            Getting the wrong column for a format doesn't error, it just returns an all-NULL
            column that looks like real data.
          </li>
          <li>
            <code>audio_capture_ok</code> — whether a spoken response is large enough to physically
            contain speech. A small number of early recordings are container files with no audio
            in them; they upload and play (or fail to play) exactly like a real short answer, so
            this flag exists rather than requiring you to know the byte threshold.
          </li>
        </ul>
        <button type="button" className="primary" disabled={exporting} onClick={() => void handleMlExport()}>
          {exporting ? 'Preparing…' : 'Download ML-ready CSV'}
        </button>

        <h4 style={{ marginBottom: '0.25rem', marginTop: '1.25rem' }}>
          2. Response level, raw — one row per answer
        </h4>
        <p className="muted small">
          Every raw column collected about every participant, including background info, consent
          answers, latency, replay counts, and audio metadata, with no derived columns added.{' '}
          <code>is_correct</code> is intentionally NULL for every format — all scoring happens in
          your own offline analysis against the answer key in the item bank, which is what the
          ML-ready file above already does for you. For <code>AUDIO_RECORD</code> responses the
          export also includes a playable URL (valid 90 days; <code>audio_storage_path</code> lets
          you regenerate it afterwards) and the reviewer's verdict as{' '}
          <code>audio_review_verdict</code> — <code>correct</code>, <code>incorrect</code> or{' '}
          <code>unclear</code>.
        </p>
        <button type="button" disabled={exporting} onClick={() => void handleExport()}>
          {exporting ? 'Preparing…' : 'Download raw response-level CSV'}
        </button>

        <h4 style={{ marginBottom: '0.25rem', marginTop: '1.25rem' }}>
          3. Participant level — one row per child
        </h4>
        <p className="muted small">
          Demographics, consent answers and session length, then per-subdomain summaries (items
          answered, mean latency, replays) and audio verdict tallies. Summaries per subdomain
          rather than one column per item, so the columns stay stable when the item bank changes.
          For per-item columns, pivot the response-level file instead.
        </p>
        <button type="button" disabled={exporting} onClick={() => void handleSummaryExport()}>
          {exporting ? 'Preparing…' : 'Download participant-level CSV'}
        </button>

        {exportMessage && <p className="muted small">{exportMessage}</p>}
      </div>
    </div>
  );
}
