/**
 * AUDIO_RECORD — record -> playback -> re-record-before-advance.
 *
 * Latency: per the design doc, t1 for this format is the pointerdown on the
 * RECORD button ("response-initiation latency"). That is captured once, via
 * onFirstInteraction, exactly like every other format — pressing "record"
 * again for a re-take does not re-arm it. Recording DURATION is tracked
 * separately as metadata (duration_ms), never as latency.
 *
 * MIME type is detected per-device via MediaRecorder.isTypeSupported()
 * (src/lib/media.ts) rather than assumed — Chrome/Android typically produce
 * WebM/Opus, Safari/iOS produce MP4/AAC.
 */

import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, MouseEvent, PointerEvent } from 'react';
import { pickSupportedAudioMimeType, MIN_RECORDING_BYTES } from '../../lib/media';
import type { AudioProps } from './types';
import { isKeyboardClick } from './types';

type Phase = 'idle' | 'requesting' | 'recording' | 'recorded' | 'error';

/**
 * Shortest take that Stop will honour.
 *
 * Record and Stop occupied the same JSX position with no `key`, so React reused
 * one DOM node across the phase flip and the trailing `click` from the tap that
 * STARTED a take could be delivered to the stop handler -- guarded only by
 * `detail === 0`, which is not reliable for touch on Android WebViews. The 31 ms
 * and 117 ms takes in the collected data are that signature. Distinct keys below
 * fix the cause; this makes any other path to the same result (a double-tap, a
 * ghost touch on a cracked digitizer) harmless. 300 ms is far below a real
 * spoken answer and imperceptible to a child pressing Stop deliberately.
 */
const MIN_TAKE_MS = 300;

export default function AudioRecord({
  disabled,
  hasAnswered,
  audioBusy,
  onFirstInteraction,
  onRecordingChange,
  blob,
  mimeType,
  onRecorded,
}: AudioProps) {
  const [phase, setPhase] = useState<Phase>(blob ? 'recorded' : 'idle');
  const [error, setError] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const startedAtRef = useRef<number>(0);

  useEffect(() => {
    // (oxlint flags this as react/set-state-in-effect; accepted — this effect
    // exists to synchronize an external resource (an object URL) with the
    // `blob` prop, which is exactly what the rule's own guidance recommends
    // effects for. There is no render-time value to derive this from instead.)
    if (!blob) {
      setPreviewUrl(null);
      return;
    }
    const url = URL.createObjectURL(blob);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [blob]);

  /**
   * False once this component has unmounted.
   *
   * getUserMedia() is awaited, and Next stays pressable during that await on the
   * re-record path (a previous blob already satisfies canAdvance). Without this
   * check the promise resolves on a dead component: the stream is assigned, a
   * recorder is started, and nothing ever stops it -- the microphone stays live
   * for the rest of the test, which on low-end Android degrades or blocks the
   * next AUDIO_RECORD item.
   */
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    return () => {
      // Stop the RECORDER before the tracks. Stopping only the tracks kills the
      // source out from under a recorder that has never been asked to flush,
      // and because start() is called with a timeslice below there may still be
      // an unsent tail. MediaRecorder.stop() delivers it; killing the stream
      // first does not. This is the teardown that produced 0-byte uploads.
      const rec = recorderRef.current;
      if (rec && rec.state !== 'inactive') {
        try {
          rec.stop();
        } catch {
          // Already inactive, or the stream died first — nothing to flush.
        }
      }
      streamRef.current?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  // Let the item screen lock audio playback while the mic is live.
  useEffect(() => {
    onRecordingChange?.(phase === 'recording');
  }, [phase, onRecordingChange]);

  async function startRecording(modality: string) {
    if (disabled || phase === 'requesting' || phase === 'recording') return;
    // Refuse to record over the item's own audio: the mic would pick the clip
    // up through the speaker and a researcher would hear it as the child's
    // answer. Guarded here rather than only on the button so the pointer,
    // keyboard and click paths are all covered by one check.
    if (audioBusy) return;
    if (!hasAnswered) onFirstInteraction(modality);

    setError(null);
    setPhase('requesting');
    try {
      // Microphone access requires a secure context (HTTPS, or localhost for
      // dev). On a plain http://<lan-ip> deployment — the most likely mistake
      // when field-testing on a phone against a laptop's dev server —
      // `navigator.mediaDevices` is undefined entirely, which otherwise throws
      // an unhelpful "Cannot read properties of undefined" here.
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error(
          'Microphone access is unavailable. This usually means the page was not opened over ' +
            'HTTPS (or localhost) — check the address bar shows a secure connection.',
        );
      }
      const type = pickSupportedAudioMimeType();
      if (!type) {
        throw new Error('This device does not report support for any audio recording format.');
      }
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (mediaErr) {
        const name = mediaErr instanceof DOMException ? mediaErr.name : '';
        if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
          throw new Error('Microphone permission was denied. Allow microphone access for this site and try again.');
        }
        if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
          throw new Error('No microphone was found on this device.');
        }
        throw mediaErr;
      }
      if (!mountedRef.current) {
        // Advanced while the permission prompt was open. Release the device
        // immediately; otherwise the mic stays live for the rest of the test.
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      streamRef.current = stream;
      const recorder = new MediaRecorder(stream, { mimeType: type });
      chunksRef.current = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunksRef.current.push(ev.data);
      };
      recorder.onstop = () => {
        const durationMs = Math.round(performance.now() - startedAtRef.current);
        const finalBlob = new Blob(chunksRef.current, { type });
        streamRef.current?.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
        if (!mountedRef.current) return;
        // A file that is only a container header is not an answer, and `size > 0`
        // does not catch it: a WebM/Opus header carrying zero audio frames is
        // exactly 110 bytes, and 18 such files reached the database looking like
        // normal recordings. Two independent signals are checked -- no delivered
        // chunk at all, and a blob below the calibrated floor.
        if (chunksRef.current.length === 0 || finalBlob.size < MIN_RECORDING_BYTES) {
          setPhase('error');
          setError(
            'তোমার কথা রেকর্ড হয়নি। আবার রেকর্ড করো, এবার একটু জোরে বলো। ' +
              '(No sound was captured — please record again.)',
          );
          return;
        }
        setPhase('recorded');
        onRecorded(finalBlob, type, durationMs);
      };
      recorderRef.current = recorder;
      startedAtRef.current = performance.now();
      // Timeslice, so audio is delivered every second instead of only on
      // stop(). If the page is torn down mid-take, whatever has already been
      // delivered survives rather than the whole take being lost.
      recorder.start(1000);
      setPhase('recording');
    } catch (err) {
      setPhase('error');
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  function stopRecording() {
    if (performance.now() - startedAtRef.current < MIN_TAKE_MS) return;
    recorderRef.current?.stop();
  }

  function handlePointerDown(e: PointerEvent<HTMLButtonElement>) {
    void startRecording(e.pointerType || 'unknown');
  }

  // Timed on keydown, not the resulting click -- see OptionGrid's module doc
  // comment for why (click-on-keyup vs pointerdown is a real latency bias).
  // The Stop button isn't latency-critical (recording duration is tracked
  // separately, not as response latency), but keydown is used there too for
  // consistent, immediate keyboard behaviour.
  function handleKeyDown(e: KeyboardEvent<HTMLButtonElement>) {
    if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return;
    e.preventDefault();
    void startRecording('keyboard');
  }

  function handleStopKeyDown(e: KeyboardEvent<HTMLButtonElement>) {
    if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return;
    e.preventDefault();
    stopRecording();
  }

  // Backstop only -- see OptionGrid's module doc comment.
  function handleClick(e: MouseEvent<HTMLButtonElement>) {
    if (!isKeyboardClick(e)) return;
    void startRecording('keyboard');
  }

  function handleStopClick(e: MouseEvent<HTMLButtonElement>) {
    if (!isKeyboardClick(e)) return;
    stopRecording();
  }

  return (
    <div className="audio-record">
      {/* The `key` on each branch is load-bearing, not tidiness. Without it
          React sees one <button> in one position and REUSES the DOM node when
          the phase flips, so the trailing `click` from the tap that started a
          take lands on the stop handler of the same physical element. Distinct
          keys force a real unmount/mount, and the browser drops the pending
          click with the node it belonged to. */}
      {phase === 'idle' || phase === 'requesting' ? (
        <button
          key="record"
          type="button"
          className="record-button"
          disabled={disabled || audioBusy || phase === 'requesting'}
          onPointerDown={handlePointerDown}
          onKeyDown={handleKeyDown}
          onClick={handleClick}
        >
          {phase === 'requesting' ? (
            <>
              শুরু হচ্ছে… <span lang="en">(Starting…)</span>
            </>
          ) : (
            <>
              ● রেকর্ড করো <span lang="en">(Record)</span>
            </>
          )}
        </button>
      ) : phase === 'recording' ? (
        <button
          key="stop"
          type="button"
          className="record-button recording"
          onPointerDown={stopRecording}
          onKeyDown={handleStopKeyDown}
          onClick={handleStopClick}
        >
          ■ থামাও <span lang="en">(Stop)</span>
        </button>
      ) : (
        <div className="record-result">
          {previewUrl && <audio controls src={previewUrl} />}
          <button
            type="button"
            className="rerecord-button"
            disabled={disabled || audioBusy}
            onPointerDown={handlePointerDown}
            onKeyDown={handleKeyDown}
            onClick={handleClick}
          >
            ● আবার রেকর্ড করো <span lang="en">(Record again)</span>
          </button>
        </div>
      )}

      {/* Says WHY the record button is greyed out, so a locked control doesn't
          read as broken. Not shown mid-recording, where Stop is the only
          relevant action. */}
      {audioBusy && phase !== 'recording' && (
        <p className="small muted" lang="bn">
          অডিও শেষ হলে রেকর্ড করতে পারবে
        </p>
      )}
      {error && <p className="error small">{error}</p>}
      {mimeType && phase === 'recorded' && (
        <p className="muted small" lang="en">format: {mimeType}</p>
      )}
    </div>
  );
}
