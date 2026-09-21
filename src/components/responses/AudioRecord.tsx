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
import { pickSupportedAudioMimeType } from '../../lib/media';
import type { AudioProps } from './types';
import { isKeyboardClick } from './types';

type Phase = 'idle' | 'requesting' | 'recording' | 'recorded' | 'error';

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
        // An empty blob is not an answer. Handing it upstream is what let a
        // silent file pass the answered-gate, upload, and reach a rater as an
        // unplayable recording. Surface it as a failed take instead, so the
        // participant simply records again.
        if (finalBlob.size === 0) {
          setPhase('error');
          setError('রেকর্ডিং সংরক্ষণ করা যায়নি। আবার রেকর্ড করো। (The recording was empty — please record again.)');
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
      {phase === 'idle' || phase === 'requesting' ? (
        <button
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
