/**
 * TestRunner — the participant test flow. One item per screen, audio-first,
 * lock-on-advance, IndexedDB draft with a same-device resume guard, and a
 * single atomic submit at the end.
 *
 * Nothing touches the database before Submit except the `sessions` row
 * `start_session()` creates at the very beginning (the approved minimal ping)
 * — every response lives only in IndexedDB until then.
 *
 * SCOPE NOTE: the schema (0001) supports a full per-item attempt history
 * (`attempt_number`, `is_superseded`) for "preserve every edit before
 * advance, not just the final one". This build submits exactly one row per
 * item — the answer as it stood at the moment of advance — not the full
 * edit history. That is a deliberate scope trim; see PHASE_2_REPORT.md.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { supabase, startSession } from '../lib/supabaseClient';
import { uploadParticipantAudio, signedItemAudioUrl, MIN_RECORDING_BYTES } from '../lib/media';
import {
  loadDraft,
  saveDraft,
  clearDraft,
  newEmptyDraft,
  allAnswered,
  hasRealAnswer,
  isDraftStale,
  type LocalDraft,
  type ResponseDraft,
  type BackgroundInfo,
  type ConsentAnswers,
} from '../lib/localDraft';
import { errorMessage, asError } from '../lib/errors';
import type { Json } from '../types/database.types';
import type { PublicItem, PublicItemOption, ResponseProps } from './responses/types';
import { isKeyboardClick } from './responses/types';
import McqTap from './responses/McqTap';
import BinaryTap from './responses/BinaryTap';
import TriTap from './responses/TriTap';
import Likert5 from './responses/Likert5';
import NumericKeypad from './responses/NumericKeypad';
import AudioRecord from './responses/AudioRecord';
import FlashJudgment from './responses/FlashJudgment';
import LetterSpan from './responses/LetterSpan';
import './testrunner.css';

type Phase =
  | 'loading'
  | 'no-items'
  | 'resume-prompt'
  | 'resume-verify'
  | 'onboarding'
  | 'background-info'
  | 'consent-questions'
  | 'pre-test-intro'
  | 'domain-intro'
  | 'running'
  | 'ready-to-submit'
  | 'submitting'
  | 'submit-error'
  // A finished session found on disk that never reached the server. Distinct
  // from 'resume-prompt': there is nothing left to answer, and the draft must
  // NOT be offered for discard the way an in-progress one is.
  | 'submit-recovery'
  | 'complete';

/** Shown once at a *domain* transition (not every subdomain change), always
 * the same four lines regardless of how the participant has answered so far
 * -- there is no real-time scoring to react to (see the no-inline-scoring
 * architecture), and the paper calls for encouragement independent of
 * performance. Domains are numbered 1-5 after the renumbering in migration
 * 0016; index 0 (entering domain 1) never gets one, since there is nothing
 * to encourage yet. */
const ENCOURAGEMENT_LINES = [
  'তুমি খুব ভালো করছ! এভাবেই চালিয়ে যাও।',
  'অর্ধেকের বেশি হয়ে গেছে, দারুণ করছ!',
  'তুমি খুব মনোযোগ দিয়ে করছ।',
  'প্রায় শেষের দিকে চলে এসেছ, খুব ভালো করছ!',
];

/** A student may play an item's instruction or stimulus audio at most this many
 * times total, counting the first (now manually-triggered) play itself -- audio
 * never autoplays on load. Does NOT apply to the once-per-domain/subdomain
 * intro audio, which stays freely repeatable. Domain 1 (Short-term Memory --
 * Digit/Letter Span) is a memory-span task and gets a stricter override:
 * exactly one play, no replay at all -- see maxAudioPlays().
 *
 * NOTE: domain numbering was revised (migration 0016) so Short-term Memory
 * is domain '1', not the original '3' -- this check MUST stay in sync with
 * whichever domain currently holds that content, or the one-play rule
 * silently applies to the wrong domain. */
const MAX_ITEM_AUDIO_PLAYS = 3;

function maxAudioPlays(item: PublicItem): number {
  return item.domain === '1' ? 1 : MAX_ITEM_AUDIO_PLAYS;
}

/**
 * A demo/orientation item -- item_code's final segment (after the last ".")
 * is exactly "0" (e.g. "1.2.0", "4.1.0"), never merely a string ending in the
 * character "0" -- that would also wrongly match a real item like "4.1.10".
 * These walk the participant through how to answer a subtask (their own
 * written/audio instructions guide them to the right answer) and are never
 * submitted to the server at all -- see handleSubmit's filter below. This is
 * the single source of truth for demo-item behavior; is_practice in the
 * database is set alongside it for the Item Bank Editor's own display, but
 * this naming convention is authoritative at runtime.
 */
function isDemoItem(item: PublicItem): boolean {
  return item.item_code.split('.').pop() === '0';
}

/**
 * Wraps a click handler so it only runs for keyboard-triggered clicks (Enter/
 * Space on a focused button) -- see isKeyboardClick's doc comment. Pair with
 * onPointerDown on the same button so mouse/touch and keyboard both work
 * without double-firing on a real tap.
 */
function onKeyboardActivate(handler: () => void) {
  return (e: { detail: number }) => {
    if (isKeyboardClick(e)) handler();
  };
}

/**
 * `item` supplies whether instruction/stimulus audio exist at all -- an item
 * with none gets NULL replay counts ("not applicable"), not 0 ("had audio,
 * replayed zero times"). See migration 0011.
 */
function emptyResponseDraft(item: PublicItem): ResponseDraft {
  return {
    itemId: item.id,
    responseClientId: crypto.randomUUID(),
    selectedOptionKey: null,
    typedValue: null,
    audioBlob: null,
    audioMimeType: null,
    audioDurationMs: null,
    stimulusFirstEndClientTs: null,
    stimulusLastEndClientTs: null,
    responseClientTs: null,
    responseLatencyFromFirstMs: null,
    responseLatencyFromLastMs: null,
    inputModality: null,
    viewportWidth: null,
    viewportHeight: null,
    replayCountInstruction: item.instruction_audio_path ? 0 : null,
    replayCountStimulus: item.stimulus_audio_path ? 0 : null,
    technicalRetryCount: 0,
    selectionChangeCount: 0,
    clientTimeOriginMs: typeof performance !== 'undefined' ? performance.timeOrigin : null,
    hasAnswered: false,
    skipped: false,
  };
}

/**
 * Speak a short prompt aloud via the browser's built-in speech synthesis, with
 * a graceful no-throw fallback. NOTE (see PHASE_2_REPORT.md): this is NOT a
 * pre-recorded human voice like the item stimuli — it is on-device TTS, tried
 * with a Bangla voice first. Bangla TTS availability varies a great deal by
 * device and OS, especially on the low-end Android hardware this study
 * anticipates, so the on-screen text is always shown as well and the flow
 * never depends on the audio actually being heard.
 */
function speak(text: string) {
  try {
    if (typeof window === 'undefined' || !window.speechSynthesis) return;
    const utter = new SpeechSynthesisUtterance(text);
    const voices = window.speechSynthesis.getVoices();
    const bnVoice = voices.find((v) => v.lang?.toLowerCase().startsWith('bn'));
    if (bnVoice) utter.voice = bnVoice;
    utter.lang = bnVoice?.lang || 'bn-BD';
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(utter);
  } catch {
    // Speech synthesis is a nice-to-have here, never a requirement.
  }
}

const AGE_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '⌫', '0', 'C'];

/**
 * Age entry for the background-info phase. Not a response component (no
 * onFirstInteraction/latency contract) since this screen is explicitly
 * excluded from time tracking -- a small inline keypad rather than reusing
 * NumericKeypad, which is built around the ResponseProps/latency contract
 * every real item uses.
 */
function AgeStep({ onSubmit }: { onSubmit: (age: number) => void }) {
  const [value, setValue] = useState('');

  function press(key: string) {
    if (key === '⌫') setValue((v) => v.slice(0, -1));
    else if (key === 'C') setValue('');
    else if (value.length < 2) setValue((v) => v + key);
  }

  const age = Number(value);
  const valid = value.length > 0 && age >= 5 && age <= 20;

  return (
    <>
      <h1 lang="bn">তোমার বয়স কত?</h1>
      <p className="muted small" lang="en">What is your age, in years?</p>
      <div className="numeric-keypad">
        <div className="numeric-display" aria-live="polite" aria-label="টাইপ করা বয়স">
          {value.length > 0 ? value : <span className="numeric-placeholder">—</span>}
        </div>
        <div className="numeric-keys">
          {AGE_KEYS.map((k) => (
            <button
              key={k}
              type="button"
              className="numeric-key"
              onPointerDown={() => press(k)}
              onClick={onKeyboardActivate(() => press(k))}
            >
              {k}
            </button>
          ))}
        </div>
      </div>
      <button
        type="button"
        className="big-choice-button primary"
        disabled={!valid}
        onPointerDown={() => valid && onSubmit(age)}
        onClick={onKeyboardActivate(() => valid && onSubmit(age))}
      >
        পরবর্তী <span lang="en">(Next)</span>
      </button>
    </>
  );
}

type DomainIntro = {
  domain: string;
  subdomain: string | null;
  intro_text: string;
  intro_audio_path: string | null;
};

export default function TestRunner() {
  const [phase, setPhase] = useState<Phase>('loading');
  const [error, setError] = useState<string | null>(null);
  const [items, setItems] = useState<PublicItem[]>([]);
  const [optionsByItem, setOptionsByItem] = useState<Record<string, PublicItemOption[]>>({});
  const [draft, setDraft] = useState<LocalDraft | null>(null);
  const draftRef = useRef<LocalDraft | null>(null);
  const introsRef = useRef<Map<string, DomainIntro>>(new Map());
  const [pendingIntroIndex, setPendingIntroIndex] = useState<number | null>(null);
  const [currentIntro, setCurrentIntro] = useState<DomainIntro | null>(null);
  const [currentEncouragement, setCurrentEncouragement] = useState<string | null>(null);

  // Scopes the pastel test-flow theme (testrunner.css) to <body> only while this
  // component is mounted, so the admin panel's plain palette is never affected.
  useEffect(() => {
    document.body.classList.add('badsq-test-mode');
    return () => document.body.classList.remove('badsq-test-mode');
  }, []);

  // Connectivity, for the submit/recovery screens only. Nothing mid-test needs
  // it: the test makes no network calls between start_session() and submit, so
  // a drop during an item is invisible and must stay that way. navigator.onLine
  // only proves the device has *a* network, not that Supabase is reachable, so
  // it is used to word the advice, never to gate the retry button.
  const [isOnline, setIsOnline] = useState(() => navigator.onLine !== false);
  /** Audio upload progress during submit, so a 17-file upload is not a blank wait. */
  const [uploadProgress, setUploadProgress] = useState<{ done: number; total: number } | null>(null);
  /** In-flight guard for submit. See the note in handleSubmit. */
  const submittingRef = useRef(false);
  useEffect(() => {
    const goOnline = () => setIsOnline(true);
    const goOffline = () => setIsOnline(false);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
    };
  }, []);

  const setAndPersistDraft = useCallback((next: LocalDraft): Promise<void> => {
    draftRef.current = next;
    setDraft(next);
    // Returned (not just fired) so callers that MUST know the draft reached
    // disk before the page can navigate away are able to await it. A rejected
    // save is swallowed: an unwritable IndexedDB costs resume, not the test.
    return saveDraft(next).catch(() => undefined);
  }, []);

  // ---------------------------------------------------------------- load
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const { data: itemRows, error: itemErr } = await supabase
          .from('public_items')
          .select('*')
          .order('domain', { ascending: true })
          .order('display_order', { ascending: true, nullsFirst: false });
        if (itemErr) throw asError('Loading the item bank failed', itemErr);
        const liveItems = (itemRows ?? []) as PublicItem[];

        const ids = liveItems.map((i) => i.id);
        const optionsMap: Record<string, PublicItemOption[]> = {};
        if (ids.length > 0) {
          const { data: optRows, error: optErr } = await supabase
            .from('public_item_options')
            .select('*')
            .in('item_id', ids);
          if (optErr) throw asError('Loading the answer options failed', optErr);
          for (const o of (optRows ?? []) as PublicItemOption[]) {
            (optionsMap[o.item_id] ??= []).push(o);
          }
          // Fixed presentation order, identical for every participant, taken
          // from item_options.display_order (migration 0023).
          //
          // Options used to be sorted by option_key and then shuffled for the
          // choice formats. Both are gone:
          //
          //   * The key sort silently broke when migration 0014 replaced
          //     A/B/C/D/E with semantic tokens — keys then sorted
          //     alphabetically by English word, which scrambled every ordered
          //     scale (the Likert-5 rendered সবসময় → প্রায়ই → খুব কম → কখনো না
          //     → মাঝে মাঝে). Order now lives in its own column because
          //     option_key can no longer carry it.
          //
          //   * The shuffle removed position bias, but it also put an
          //     unrecorded random component into response latency — the
          //     presented order was never stored, so that variance could not
          //     be modelled or even reconstructed downstream. Latency is a
          //     primary measure here, so that cost outweighs the benefit. The
          //     4.1 answer key was rebalanced to A:2/B:2/C:3/D:3 in migration
          //     0016, so a fixed order does not park the correct answer in one
          //     position.
          //
          // Ties and NULLs fall back to option_key so ordering is always total
          // and never depends on the order PostgREST happened to return rows.
          for (const list of Object.values(optionsMap)) {
            list.sort(
              (a, b) =>
                (a.display_order ?? 99) - (b.display_order ?? 99) ||
                a.option_key.localeCompare(b.option_key),
            );
          }
        }

        // `active` is the on/off switch for these screens. It used to be
        // ignored here, which made the column inert; honouring it means an
        // intro can be retired (and later restored) by flipping one boolean,
        // with the text preserved in the database either way. All 17 were
        // switched off in migration 0024 -- the instruction is now carried by
        // each subdomain's demo-item audio, so the screen was a second,
        // read-only copy of the same instruction.
        const { data: introRows, error: introErr } = await supabase
          .from('domain_intros')
          .select('domain, subdomain, intro_text, intro_audio_path')
          .eq('active', true);
        if (introErr) throw asError('Loading the domain intros failed', introErr);
        introsRef.current = new Map(
          ((introRows ?? []) as DomainIntro[]).map((i) => [`${i.domain}|${i.subdomain ?? ''}`, i]),
        );

        const existing = await loadDraft();

        if (cancelled) return;
        setItems(liveItems);
        setOptionsByItem(optionsMap);

        if (liveItems.length === 0) {
          setPhase('no-items');
          return;
        }

        // Resume on ANY saved draft, not only one with answered items.
        //
        // This used to require `responses` to be non-empty, so refreshing at
        // any point before the first answer -- onboarding, age/class/gender,
        // the consent questions, even the first demo item -- threw all of it
        // away AND minted a second `sessions` row via beginFreshSession().
        // That is where the pile of abandoned in_progress sessions came from.
        // A draft only exists once start_session() has run, so its presence
        // already means "this browser has a session in flight"; reusing it is
        // strictly better than starting another.
        // A draft that has sat untouched past the resume window is almost
        // certainly the PREVIOUS participant's, not this one's -- on a shared
        // or re-handed device that is exactly how Student A's session leaks
        // into Student B's data. Discard it without ever offering the choice,
        // so contamination does not depend on a child reading the prompt.
        if (existing?.sealedAtMs != null) {
          // A COMPLETED session that never reached the server. It must not go
          // through the resume prompt: "a different student" there calls
          // clearDraft(), which would destroy finished data that only exists
          // on this device. The only offered action is to send it again.
          draftRef.current = existing;
          setDraft(existing);
          setPhase('submit-recovery');
        } else if (existing && isDraftStale(existing)) {
          await clearDraft();
          await beginFreshSession();
        } else if (existing) {
          draftRef.current = existing;
          setDraft(existing);
          setPhase('resume-prompt');
        } else {
          await beginFreshSession();
        }
      } catch (e) {
        if (!cancelled) {
          setError(errorMessage(e));
          setPhase('loading');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // Intentionally empty: this effect runs once, on mount, to load the item
    // bank and resolve any existing draft. beginFreshSession/handleResume* are
    // re-created each render but are only ever invoked from user interaction
    // after this effect has settled, not from the effect itself re-running.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function beginFreshSession() {
    try {
      const { sessionId, assignedCode } = await startSession();
      const fresh = newEmptyDraft(sessionId, assignedCode);
      // AWAITED, not fire-and-forget. start_session() has already written a
      // `sessions` row server-side; if the participant navigates away (browser
      // Back) before this draft lands on disk, the next visit finds no draft,
      // starts ANOTHER session, and the first becomes an orphaned in_progress
      // row. Awaiting closes that window.
      await setAndPersistDraft(fresh);
      setPhase('onboarding');
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  /**
   * Ask for the microphone at the very start, then continue regardless of the
   * answer.
   *
   * The first spoken item (2.1 Elision) sits roughly twenty screens in. Asking
   * there meant a child could work through Domain 1, hit the permission
   * prompt, have it denied or dismissed by a hurried supervisor, and then be
   * unable to continue at all -- the no-skip gate is hard, so that ends the
   * session with the work already done thrown away. Asking up front moves
   * that failure to the one moment when restarting costs nothing.
   *
   * Deliberately NOT blocking: a denial still lets them proceed. Domains 1,
   * 3 and 4 need no microphone at all, so refusing here must not lock a child
   * out of the parts they can do. The per-item recorder still surfaces its own
   * error if permission is missing when it is actually needed.
   */
  async function startAndRequestMic() {
    setPhase('background-info');
    try {
      const stream = await navigator.mediaDevices?.getUserMedia({ audio: true });
      // Release it immediately -- this was a permission prompt, not a recording.
      stream?.getTracks().forEach((t) => t.stop());
    } catch {
      // Denied, dismissed, or unavailable (e.g. non-HTTPS). Handled at the
      // item that needs it.
    }
  }

  function consentComplete(c: ConsentAnswers): boolean {
    return c.q1DoctorEval !== null && c.q2ExtraPrimarySupport !== null && c.q3FamilyHistory !== null;
  }

  /**
   * "Continue" does NOT resume straight away. It first asks back one or two of
   * the background answers already sitting in the draft, and only resumes on a
   * match.
   *
   * The failure this guards is a device handed from one student to the next
   * inside the resume window: without a check, a single mistaken tap appends
   * Student B's answers to Student A's session, and nothing downstream can
   * separate them again. Re-asking class and gender is not proof of identity --
   * two classmates of the same gender still collide -- but it turns a one-tap
   * mistake into a deliberate one, and costs a genuine resumer two taps.
   *
   * Only fields the draft actually has are checked. A student interrupted
   * during onboarding, before answering anything, has nothing to verify
   * against and nothing yet worth contaminating, so they resume directly.
   */
  function handleResumeYes() {
    const d = draftRef.current;
    if (!d) return;
    if (d.classGrade != null) {
      setVerifyStep('class');
      setPhase('resume-verify');
      return;
    }
    if (d.background.gender != null) {
      setVerifyStep('gender');
      setPhase('resume-verify');
      return;
    }
    proceedWithResume();
  }

  function handleVerifyClass(grade: 6 | 7 | 8) {
    const d = draftRef.current;
    if (!d) return;
    if (grade !== d.classGrade) {
      void handleResumeNo();
      return;
    }
    if (d.background.gender != null) {
      setVerifyStep('gender');
      return;
    }
    proceedWithResume();
  }

  function handleVerifyGender(gender: NonNullable<BackgroundInfo['gender']>) {
    const d = draftRef.current;
    if (!d) return;
    if (gender !== d.background.gender) {
      void handleResumeNo();
      return;
    }
    proceedWithResume();
  }

  function proceedWithResume() {
    const d = draftRef.current;
    if (!d) return;
    // Land them where they actually stopped. A draft with nothing filled in
    // yet resumes at onboarding rather than dropping them straight into the
    // age question with no context.
    const startedBackground =
      d.classGrade != null ||
      d.background.ageYears != null ||
      d.background.gender != null ||
      d.background.homeArea != null;
    if (!startedBackground) {
      setPhase('onboarding');
      return;
    }
    if (!d.classGrade) {
      setPhase('background-info');
      return;
    }
    if (!consentComplete(d.consent)) {
      setPhase('consent-questions');
      return;
    }
    enterItemOrIntro(d.currentItemIndex);
  }

  async function handleResumeNo() {
    await clearDraft();
    await beginFreshSession();
  }

  useEffect(() => {
    if (phase === 'resume-prompt') {
      speak('আপনি কি আপনার আগের সেশন চালিয়ে যেতে চান, নাকি এটি একজন ভিন্ন শিক্ষার্থী?');
    }
    if (phase === 'resume-verify') {
      speak('চালিয়ে যাওয়ার আগে তোমার তথ্যটি আবার নিশ্চিত করো।');
    }
  }, [phase]);

  // ---------------------------------------------------- background info
  // No time tracking here, per instruction -- these are demographic/fairness
  // fields (see design doc), not test responses, so nothing about the timing
  // of answering them is recorded.
  const [bgStep, setBgStep] = useState<'age' | 'class' | 'gender' | 'home_area'>('age');
  /** Which background answer the resume identity check is currently asking back. */
  const [verifyStep, setVerifyStep] = useState<'class' | 'gender'>('class');

  function patchBackground(patch: Partial<BackgroundInfo>) {
    if (!draftRef.current) return;
    setAndPersistDraft({ ...draftRef.current, background: { ...draftRef.current.background, ...patch } });
  }

  function setAgeYears(age: number) {
    patchBackground({ ageYears: age });
    setBgStep('class');
  }

  function setClassGrade(grade: 6 | 7 | 8) {
    if (!draftRef.current) return;
    setAndPersistDraft({ ...draftRef.current, classGrade: grade });
    setBgStep('gender');
  }

  function setGender(gender: BackgroundInfo['gender']) {
    patchBackground({ gender });
    setBgStep('home_area');
  }

  function setHomeArea(homeArea: BackgroundInfo['homeArea']) {
    patchBackground({ homeArea });
    setPhase('consent-questions');
  }

  // ---------------------------------------------------- consent questions
  // Replicates the three family-history questions from the paper parental-
  // consent form -- the participant selects what their parent already marked
  // there. No time tracking, same reasoning as background info.
  const [consentStep, setConsentStep] = useState<'q1' | 'q2' | 'q3'>('q1');

  function patchConsent(patch: Partial<ConsentAnswers>) {
    if (!draftRef.current) return;
    setAndPersistDraft({ ...draftRef.current, consent: { ...draftRef.current.consent, ...patch } });
  }

  function setQ1(choice: 'doctor' | 'school' | 'no' | 'not_sure') {
    patchConsent({
      q1DoctorEval: choice === 'doctor',
      q1SchoolEval: choice === 'school',
      q1NotSure: choice === 'not_sure',
    });
    setConsentStep('q2');
  }

  function setQ2(value: ConsentAnswers['q2ExtraPrimarySupport']) {
    patchConsent({ q2ExtraPrimarySupport: value });
    setConsentStep('q3');
  }

  function setQ3(value: ConsentAnswers['q3FamilyHistory']) {
    patchConsent({ q3FamilyHistory: value });
    setPhase('pre-test-intro');
  }

  // ------------------------------------------------------------- running
  const currentIndex = draft?.currentItemIndex ?? 0;
  const currentItem = items[currentIndex] ?? null;

  /** Does the item at `index` start a new domain/subdomain group -- i.e. does
   * it need an intro screen before it? Index 0 always does (start of the
   * first group). Fixed, non-adaptive order, so this is a pure function of
   * position -- see design doc: no randomization of item/section order. */
  function needsIntroBefore(index: number): boolean {
    if (index <= 0 || index >= items.length) return index === 0 && items.length > 0;
    const cur = items[index];
    const prev = items[index - 1];
    return cur.domain !== prev.domain || cur.subdomain !== prev.subdomain;
  }

  function introFor(index: number): DomainIntro | undefined {
    const item = items[index];
    if (!item) return undefined;
    return (
      introsRef.current.get(`${item.domain}|${item.subdomain ?? ''}`) ??
      introsRef.current.get(`${item.domain}|`)
    );
  }

  /** True only at a *domain* boundary (not a subdomain-only change within the
   * same domain) -- encouragement lines are between-domain, per the paper. */
  function isNewDomain(index: number): boolean {
    if (index <= 0 || index >= items.length) return false;
    return items[index].domain !== items[index - 1].domain;
  }

  /** One of ENCOURAGEMENT_LINES, picked deterministically from the domain
   * number being entered (domains are '1'-'5' after migration 0016) -- never
   * from participant performance, and stable across a resumed session. */
  function encouragementFor(index: number): string | null {
    if (!isNewDomain(index)) return null;
    const domainNum = Number(items[index].domain);
    if (!Number.isFinite(domainNum)) return null;
    const i = ((domainNum - 2) % ENCOURAGEMENT_LINES.length + ENCOURAGEMENT_LINES.length) % ENCOURAGEMENT_LINES.length;
    return ENCOURAGEMENT_LINES[i];
  }

  /** Route to `index`'s item, via its domain/subdomain intro screen first if
   * one exists and hasn't been shown yet for this group, or an encouragement
   * line if this is a domain boundary (shown even where no domain_intros
   * content has been authored yet for that domain). */
  function enterItemOrIntro(index: number) {
    if (!draftRef.current) return;
    if (index >= items.length) {
      setPhase('ready-to-submit');
      return;
    }

    // Persist the target index BEFORE branching, so `currentItemIndex` always
    // means "where the participant is now" -- including while a between-domain
    // transition screen is showing.
    //
    // It used to be written only on the way into 'running', with the pending
    // index held in `pendingIntroIndex` (plain component state, never saved).
    // Refreshing on a transition screen therefore resumed from the LAST item
    // they had finished and made them answer it a second time before the flow
    // caught up. Writing it here means a refresh re-enters this same function
    // with the same index, which simply re-shows the transition screen.
    setAndPersistDraft({ ...draftRef.current, currentItemIndex: index });

    if (needsIntroBefore(index)) {
      const intro = introFor(index) ?? null;
      const encouragement = encouragementFor(index);
      if (intro || encouragement) {
        setCurrentIntro(intro);
        setCurrentEncouragement(encouragement);
        setPendingIntroIndex(index);
        setPhase('domain-intro');
        return;
      }
    }
    setPhase('running');
  }

  function handleIntroContinue() {
    if (!draftRef.current || pendingIntroIndex === null) return;
    // No index to advance here any more -- enterItemOrIntro persisted it
    // before this screen was shown. This only clears the transition state and
    // reveals the item that `currentItemIndex` already points at.
    setPendingIntroIndex(null);
    setCurrentIntro(null);
    setCurrentEncouragement(null);
    setPhase('running');
  }

  function updateCurrentResponse(patch: Partial<ResponseDraft>) {
    if (!draftRef.current || !currentItem) return;
    const prev = draftRef.current.responses[currentItem.id] ?? emptyResponseDraft(currentItem);

    // Count genuine changes of mind, and only those. Counted here rather than
    // at each response component so no future format can forget to.
    //
    // selectedOptionKey only: for the typed formats every keystroke rewrites
    // typedValue ('7' -> '79' -> '792'), and counting those would report
    // ordinary typing as indecision. Those items therefore report 0, which is
    // honest -- they have no "selection" to change.
    //
    // The FIRST answer is not a change: only a replacement of an existing,
    // different choice increments.
    const changedChoice =
      patch.selectedOptionKey !== undefined &&
      prev.selectedOptionKey !== null &&
      patch.selectedOptionKey !== prev.selectedOptionKey;

    const merged: ResponseDraft = { ...prev, ...patch };
    if (changedChoice) merged.selectionChangeCount = prev.selectionChangeCount + 1;

    const next: LocalDraft = {
      ...draftRef.current,
      responses: { ...draftRef.current.responses, [currentItem.id]: merged },
    };
    setAndPersistDraft(next);
  }

  function handleFirstInteraction(pointerType: string) {
    if (!currentItem) return;
    const now = performance.now();
    const r = draftRef.current?.responses[currentItem.id] ?? emptyResponseDraft(currentItem);
    updateCurrentResponse({
      hasAnswered: true,
      responseClientTs: now,
      inputModality: normaliseModality(pointerType),
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      responseLatencyFromFirstMs: r.stimulusFirstEndClientTs != null ? now - r.stimulusFirstEndClientTs : null,
      responseLatencyFromLastMs: r.stimulusLastEndClientTs != null ? now - r.stimulusLastEndClientTs : null,
    });
  }

  function normaliseModality(pointerType: string): ResponseDraft['inputModality'] {
    if (pointerType === 'touch' || pointerType === 'mouse' || pointerType === 'pen' || pointerType === 'keyboard') {
      return pointerType;
    }
    return 'unknown';
  }

  function goToNextItem() {
    if (!draftRef.current) return;
    enterItemOrIntro(draftRef.current.currentItemIndex + 1);
  }

  // ------------------------------------------------------------- submit
  /**
   * Did this session actually reach the server, despite the client seeing an
   * error?
   *
   * A commit whose REPLY was lost -- routine on a flaky mobile link, and most
   * likely immediately after seventeen uploads -- is indistinguishable from a
   * failure at the client. It must not be treated as one: submit_session()
   * requires status 'in_progress', so every retry throws the same generic
   * error, and the storage policy refuses re-uploads on a completed session.
   * Without this check the child sits on the recovery screen being told not to
   * clear their browser data until it succeeds, and it never can.
   *
   * RLS lets a participant read their own session row (sessions_select allows
   * auth_uid = auth.uid()), so this needs no new privilege.
   */
  async function sessionAlreadySubmitted(sessionId: string): Promise<boolean> {
    try {
      const { data, error } = await supabase
        .from('sessions')
        .select('status')
        .eq('id', sessionId)
        .maybeSingle();
      if (error || !data) return false;
      return data.status === 'completed';
    } catch {
      // Offline, or the probe itself failed. Fall through to the error screen;
      // the next retry will probe again.
      return false;
    }
  }

  async function handleSubmit() {
    if (!draftRef.current) return;
    // `disabled` on a button is an affordance, not a guarantee -- the same
    // reasoning that produced advancedRef for Next. A double entry starts two
    // upload batches and two RPCs; the loser rolls back on the
    // anonymized_code unique index and the child is shown an error for a
    // session that in fact succeeded.
    if (submittingRef.current) return;
    submittingRef.current = true;
    const sessionId = draftRef.current.sessionId;
    setPhase('submitting');
    setError(null);
    try {
      // Seal BEFORE any upload work begins. From this point the draft is a
      // finished session awaiting upload rather than a test in flight, and it
      // has to outlive the 3-minute resume window until it actually lands.
      if (draftRef.current.sealedAtMs == null) {
        await setAndPersistDraft({ ...draftRef.current, sealedAtMs: Date.now() });
      }
      const d = draftRef.current;
      const responsesPayload: Record<string, Json>[] = [];
      const uploads: {
        payloadIndex: number;
        blob: Blob;
        mimeType: string;
        durationMs: number | null;
        responseClientId: string;
      }[] = [];
      for (const item of items) {
        // Demo/orientation items (item_code ending ".0") are never part of
        // the dataset -- the participant is guided through them by their own
        // written/audio instructions, not independently tested.
        if (isDemoItem(item)) continue;
        const r = d.responses[item.id];
        if (!r) continue;

        // Collected here, uploaded concurrently after the loop. The size floor
        // is the last line of defence — hasRealAnswer should already have
        // refused anything below it — and it is a floor rather than `> 0`
        // because a container header with no audio frames is 110 bytes.
        if (r.audioBlob && r.audioBlob.size >= MIN_RECORDING_BYTES && r.audioMimeType) {
          uploads.push({
            payloadIndex: responsesPayload.length,
            blob: r.audioBlob,
            mimeType: r.audioMimeType,
            durationMs: r.audioDurationMs,
            responseClientId: r.responseClientId,
          });
        }

        responsesPayload.push({
          item_id: item.id,
          attempt_number: 1,
          is_superseded: false,
          selected_option_key: r.selectedOptionKey,
          typed_value: r.typedValue,
          stimulus_first_end_client_ts: r.stimulusFirstEndClientTs,
          stimulus_last_end_client_ts: r.stimulusLastEndClientTs,
          response_client_ts: r.responseClientTs,
          response_latency_from_first_ms: r.responseLatencyFromFirstMs,
          response_latency_from_last_ms: r.responseLatencyFromLastMs,
          input_modality: r.inputModality,
          viewport_width: r.viewportWidth,
          viewport_height: r.viewportHeight,
          replay_count_instruction: r.replayCountInstruction,
          replay_count_stimulus: r.replayCountStimulus,
          technical_retry_count: r.technicalRetryCount,
          selection_change_count: r.selectionChangeCount ?? 0,
          // Per-response, not per-session: a participant who resumed after a
          // reload has responses from two different page loads, and only this
          // makes their timestamps comparable (and the reload visible).
          client_time_origin_ms: r.clientTimeOriginMs ?? null,
        });
      }

      // Uploads run CONCURRENTLY, in small batches.
      //
      // They used to be awaited one at a time inside the loop above: 17 round
      // trips in series, each carrying ~58 kB over a Bangladeshi mobile link.
      // Latency dominated, and that is the whole of the 30-40 second submit —
      // it was never Supabase load. The cap keeps a phone from opening every
      // socket at once, which on a weak connection is slower, not faster.
      const UPLOAD_CONCURRENCY = 4;
      setUploadProgress({ done: 0, total: uploads.length });
      for (let i = 0; i < uploads.length; i += UPLOAD_CONCURRENCY) {
        const batch = uploads.slice(i, i + UPLOAD_CONCURRENCY);
        const paths = await Promise.all(
          batch.map((u) => uploadParticipantAudio(d.sessionId, u.responseClientId, u.blob, u.mimeType)),
        );
        batch.forEach((u, k) => {
          const payload = responsesPayload[u.payloadIndex];
          payload.audio_storage_path = paths[k];
          payload.audio_mime_type = u.mimeType;
          payload.audio_duration_ms = u.durationMs;
          payload.audio_file_size_bytes = u.blob.size;
        });
        setUploadProgress({ done: Math.min(i + batch.length, uploads.length), total: uploads.length });
      }

      const { error: rpcErr } = await supabase.rpc('submit_session', {
        p_session_id: d.sessionId,
        // anonymized_code is deliberately NOT sent — submit_session() takes it
        // from the session row and ignores any client-supplied value.
        p_participant: {
          class_grade: String(d.classGrade),
          age_years: d.background.ageYears != null ? String(d.background.ageYears) : '',
          gender: d.background.gender ?? '',
          home_area: d.background.homeArea ?? '',
        },
        p_responses: responsesPayload,
        p_consent: {
          q1_doctor_eval: d.consent.q1DoctorEval,
          q1_school_eval: d.consent.q1SchoolEval,
          q1_not_sure: d.consent.q1NotSure,
          q2_extra_primary_support: d.consent.q2ExtraPrimarySupport,
          q3_family_history: d.consent.q3FamilyHistory,
        },
      });
      if (rpcErr) throw rpcErr;

      await clearDraft();
      setPhase('complete');
    } catch (e) {
      // Before reporting failure, ask whether the session actually landed. A
      // lost reply after a successful commit is otherwise a permanent trap.
      if (await sessionAlreadySubmitted(sessionId)) {
        await clearDraft();
        setPhase('complete');
        return;
      }
      // Deliberately do NOT clear the draft on a real failure -- see module doc.
      setError(errorMessage(e));
      setPhase('submit-error');
    } finally {
      submittingRef.current = false;
    }
  }

  const allItemIds = useMemo(() => items.map((i) => i.id), [items]);
  const readyToSubmit = draft ? allAnswered(draft, allItemIds) : false;

  // ------------------------------------------------------------- render
  if (phase === 'loading') {
    return (
      <main className="runner-shell">
        {error ? (
          // A failed item-bank load or start_session() used to leave a dead
          // English sentence and no control at all: the child had to know to
          // reload the page, and every minute spent not knowing ate into the
          // 3-minute draft window. The retry is in Bangla and is the only
          // thing on screen.
          <div className="tr-card">
            <h1 lang="bn">পরীক্ষা চালু করা যায়নি</h1>
            <p lang="bn">
              ইন্টারনেট সংযোগ দেখে নাও, তারপর নিচের বোতামে চাপ দাও।
            </p>
            <button
              type="button"
              className="big-choice-button primary"
              onPointerDown={() => window.location.reload()}
              onClick={onKeyboardActivate(() => window.location.reload())}
            >
              আবার চেষ্টা করো
            </button>
            <p className="muted small" lang="en">
              Could not load the test: {error}. Tell your teacher if this keeps happening.
            </p>
          </div>
        ) : (
          <p className="muted" lang="bn">
            অপেক্ষা করো…
          </p>
        )}
      </main>
    );
  }

  if (phase === 'no-items') {
    return (
      <main className="runner-shell">
        <div className="tr-card">
          <h1 lang="bn">এখনো কোনো প্রশ্ন যোগ করা হয়নি</h1>
          <p className="muted small" lang="en">
            No test items are configured yet. Please tell your teacher or the research team.
          </p>
        </div>
      </main>
    );
  }

  if (phase === 'resume-prompt') {
    return (
      <main className="runner-shell resume-prompt">
        <div className="tr-card">
          <h1 lang="bn">আপনি কি চালিয়ে যেতে চান?</h1>
          <p lang="bn">
            মনে হচ্ছে একটি অসম্পূর্ণ সেশন আছে। আপনি কি আগের সেশন চালিয়ে যেতে চান, নাকি এটি একজন ভিন্ন শিক্ষার্থী?
          </p>
          <p className="muted small" lang="en">
            (Is this you continuing your earlier session, or a different student? A shared device
            never resumes automatically.)
          </p>
          {/* "New student" is deliberately first and visually primary: it is
              the safe answer, it is the correct answer on any shared device,
              and it is what a child taps reflexively. Continuing someone
              else's session is the one that should take deliberate intent. */}
          <div className="big-choice-row">
            <button
              type="button"
              className="big-choice-button"
              onPointerDown={() => void handleResumeNo()}
              onClick={onKeyboardActivate(() => void handleResumeNo())}
            >
              না, নতুন শিক্ষার্থী
            </button>
            <button
              type="button"
              className="big-choice-button secondary"
              onPointerDown={() => handleResumeYes()}
              onClick={onKeyboardActivate(() => handleResumeYes())}
            >
              হ্যাঁ, চালিয়ে যাব
            </button>
          </div>
        </div>
      </main>
    );
  }

  if (phase === 'resume-verify' && draft) {
    return (
      <main className="runner-shell resume-prompt">
        <div className="tr-card">
          {verifyStep === 'class' && (
            <>
              <h1 lang="bn">তোমার শ্রেণি কত?</h1>
              <p className="muted small" lang="en">
                (Confirm your class to continue your earlier session.)
              </p>
              <div className="big-choice-row">
                {[6, 7, 8].map((g) => (
                  <button
                    key={g}
                    type="button"
                    className="big-choice-button"
                    onPointerDown={() => handleVerifyClass(g as 6 | 7 | 8)}
                    onClick={onKeyboardActivate(() => handleVerifyClass(g as 6 | 7 | 8))}
                  >
                    {g}
                  </button>
                ))}
              </div>
            </>
          )}
          {verifyStep === 'gender' && (
            <>
              <h1 lang="bn">তুমি কি ছেলে, মেয়ে, নাকি বলতে চাও না?</h1>
              <p className="muted small" lang="en">
                (Confirm this to continue your earlier session.)
              </p>
              <div className="big-choice-row">
                <button
                  type="button"
                  className="big-choice-button"
                  onPointerDown={() => handleVerifyGender('boy')}
                  onClick={onKeyboardActivate(() => handleVerifyGender('boy'))}
                >
                  ছেলে
                </button>
                <button
                  type="button"
                  className="big-choice-button"
                  onPointerDown={() => handleVerifyGender('girl')}
                  onClick={onKeyboardActivate(() => handleVerifyGender('girl'))}
                >
                  মেয়ে
                </button>
                <button
                  type="button"
                  className="big-choice-button"
                  onPointerDown={() => handleVerifyGender('prefer_not_to_say')}
                  onClick={onKeyboardActivate(() => handleVerifyGender('prefer_not_to_say'))}
                >
                  বলতে চাই না
                </button>
              </div>
            </>
          )}
        </div>
      </main>
    );
  }

  // Two written-instruction screens, both deliberately outside all timing:
  // no onFirstInteraction wiring, no latency capture, nothing recorded --
  // they exist only to be read. 'onboarding' runs before the background-info
  // questions; 'pre-test-intro' runs after those and the consent questions,
  // immediately before the first domain.
  if (phase === 'onboarding') {
    return (
      <main className="runner-shell">
        <div className="tr-card">
          <p lang="bn" className="stimulus-text">
            শুরু করার আগে তোমার সম্পর্কে কয়েকটা ছোট তথ্য জানতে চাই। এটা কোনো প্রশ্নের উত্তর না, শুধু তোমার বয়স,
            শ্রেণি, এবং তুমি কোথায় থাকো, এইটুকু জানলে হবে। তোমার বয়স কত, সংখ্যায় লিখো। তারপর তুমি কোন শ্রেণিতে
            পড়ো, আর তুমি ছেলে না মেয়ে, সেটা বলো, যদি বলতে না চাও তাহলে "বলতে চাই না"-তে চাপ দিতে পারো। সবশেষে
            তুমি শহরে থাকো না গ্রামে থাকো, সেটা বলো। এবার শুরু করি।
          </p>
          <p className="muted small" lang="bn">
            কিছু প্রশ্নে তোমাকে কথা বলে উত্তর দিতে হবে, তাই মাইক্রোফোন ব্যবহারের অনুমতি চাওয়া হবে। "Allow"-তে চাপ
            দিও।
          </p>
          <button
            type="button"
            className="big-choice-button primary"
            onPointerDown={() => void startAndRequestMic()}
            onClick={onKeyboardActivate(() => void startAndRequestMic())}
          >
            শুরু করি (Start)
          </button>
        </div>
      </main>
    );
  }

  if (phase === 'pre-test-intro') {
    return (
      <main className="runner-shell">
        <div className="tr-card">
          <p lang="bn" className="stimulus-text">
            হ্যালো! আজ আমরা কয়েকটা মজার খেলা খেলব। প্রথমে তোমার সম্পর্কে ছোট কয়েকটা প্রশ্ন, তারপর ৫টা ধাপের
            খেলা, আর সবশেষে নিজের সম্পর্কে আরও কয়েকটা ছোট প্রশ্ন। প্রতিটা ধাপ শুরুর আগে আমি তোমাকে বলে দেব কী
            করতে হবে, আর একটা ছোট প্র্যাকটিসও করতে পারবে। কোনো উত্তর ভুল হলে চিন্তার কিছু নেই, এটা পরীক্ষা না,
            শুধু তোমাকে বোঝার একটা উপায়। কোনো নির্দেশনা আবার শুনতে চাইলে বাটনে চাপ দিও। তৈরি? চলো শুরু করি।
          </p>
          <button
            type="button"
            className="big-choice-button primary"
            onPointerDown={() => enterItemOrIntro(0)}
            onClick={onKeyboardActivate(() => enterItemOrIntro(0))}
          >
            চলো শুরু করি <span lang="en">(Continue)</span>
          </button>
        </div>
      </main>
    );
  }

  if (phase === 'background-info') {
    return (
      <main className="runner-shell">
        <div className="tr-card">
          {bgStep === 'age' && (
            <AgeStep onSubmit={setAgeYears} />
          )}
          {bgStep === 'class' && (
            <>
              <h1 lang="bn">তোমার শ্রেণি কত?</h1>
              <p className="muted small" lang="en">What class/grade are you in?</p>
              <div className="big-choice-row">
                {[6, 7, 8].map((g) => (
                  <button
                    key={g}
                    type="button"
                    className="big-choice-button"
                    onPointerDown={() => setClassGrade(g as 6 | 7 | 8)}
                    onClick={onKeyboardActivate(() => setClassGrade(g as 6 | 7 | 8))}
                  >
                    {g}
                  </button>
                ))}
              </div>
            </>
          )}
          {bgStep === 'gender' && (
            <>
              <h1 lang="bn">তুমি কি ছেলে, মেয়ে, নাকি বলতে চাও না?</h1>
              <p className="muted small" lang="en">Are you a boy, a girl, or would you rather not say?</p>
              <div className="big-choice-row">
                <button
                  type="button"
                  className="big-choice-button"
                  onPointerDown={() => setGender('boy')}
                  onClick={onKeyboardActivate(() => setGender('boy'))}
                >
                  ছেলে
                </button>
                <button
                  type="button"
                  className="big-choice-button"
                  onPointerDown={() => setGender('girl')}
                  onClick={onKeyboardActivate(() => setGender('girl'))}
                >
                  মেয়ে
                </button>
                <button
                  type="button"
                  className="big-choice-button"
                  onPointerDown={() => setGender('prefer_not_to_say')}
                  onClick={onKeyboardActivate(() => setGender('prefer_not_to_say'))}
                >
                  বলতে চাই না
                </button>
              </div>
            </>
          )}
          {bgStep === 'home_area' && (
            <>
              <h1 lang="bn">তুমি কি শহরে থাকো, নাকি গ্রামে?</h1>
              <p className="muted small" lang="en">Do you live in a city (urban) or a village (rural)?</p>
              <div className="big-choice-row">
                <button
                  type="button"
                  className="big-choice-button"
                  onPointerDown={() => setHomeArea('urban')}
                  onClick={onKeyboardActivate(() => setHomeArea('urban'))}
                >
                  শহর
                </button>
                <button
                  type="button"
                  className="big-choice-button"
                  onPointerDown={() => setHomeArea('rural')}
                  onClick={onKeyboardActivate(() => setHomeArea('rural'))}
                >
                  গ্রাম
                </button>
              </div>
            </>
          )}
        </div>
      </main>
    );
  }

  if (phase === 'consent-questions') {
    return (
      <main className="runner-shell">
        <div className="tr-card">
          {consentStep === 'q1' && (
            <>
              <h1 lang="bn">
                তোমার পড়া বা লেখায় সমস্যার জন্য কোনো ডাক্তার, মনোবিজ্ঞানী বা বিদ্যালয় কর্তৃক পরীক্ষা করানো হয়েছে?
              </h1>
              <p className="muted small" lang="en">
                Has your parent told you whether any doctor, psychologist, or school ever tested you
                for a reading/writing difficulty? Pick what they marked on the paper form.
              </p>
              <div className="big-choice-row">
                <button type="button" className="big-choice-button" onPointerDown={() => setQ1('doctor')} onClick={onKeyboardActivate(() => setQ1('doctor'))}>
                  হ্যাঁ, ডাক্তার/মনোবিজ্ঞানী দ্বারা
                </button>
                <button type="button" className="big-choice-button" onPointerDown={() => setQ1('school')} onClick={onKeyboardActivate(() => setQ1('school'))}>
                  হ্যাঁ, বিদ্যালয় কর্তৃক
                </button>
                <button type="button" className="big-choice-button" onPointerDown={() => setQ1('no')} onClick={onKeyboardActivate(() => setQ1('no'))}>
                  না
                </button>
                <button type="button" className="big-choice-button" onPointerDown={() => setQ1('not_sure')} onClick={onKeyboardActivate(() => setQ1('not_sure'))}>
                  নিশ্চিত না
                </button>
              </div>
            </>
          )}
          {consentStep === 'q2' && (
            <>
              <h1 lang="bn">
                প্রাথমিক বিদ্যালয়ে (শ্রেণি ১-৫) থাকা অবস্থায় পড়া বা লেখায় সমস্যার জন্য তোমার কি অতিরিক্ত সাহায্য নিতে হয়েছিল?
              </h1>
              <p className="muted small" lang="en">
                Did you need extra help while in primary school (classes 1-5) because of
                reading/writing difficulty? Pick what your parent marked.
              </p>
              <div className="big-choice-row">
                <button type="button" className="big-choice-button" onPointerDown={() => setQ2('yes')} onClick={onKeyboardActivate(() => setQ2('yes'))}>
                  হ্যাঁ
                </button>
                <button type="button" className="big-choice-button" onPointerDown={() => setQ2('no')} onClick={onKeyboardActivate(() => setQ2('no'))}>
                  না
                </button>
                <button type="button" className="big-choice-button" onPointerDown={() => setQ2('not_sure')} onClick={onKeyboardActivate(() => setQ2('not_sure'))}>
                  নিশ্চিত না
                </button>
              </div>
            </>
          )}
          {consentStep === 'q3' && (
            <>
              <h1 lang="bn">
                তোমার পরিবারে (মা, বাবা, ভাই অথবা বোন) কারো পড়তে, বানান বা লিখতে ডিসলেক্সিয়ার ধরনের সমস্যা আছে বা ছিল বলে চিহ্নিত হয়েছে?
              </h1>
              <p className="muted small" lang="en">
                Has anyone in your family (mother, father, brother, or sister) been identified with a
                dyslexia-type difficulty? Pick what your parent marked.
              </p>
              <div className="big-choice-row">
                <button type="button" className="big-choice-button" onPointerDown={() => setQ3('yes')} onClick={onKeyboardActivate(() => setQ3('yes'))}>
                  হ্যাঁ
                </button>
                <button type="button" className="big-choice-button" onPointerDown={() => setQ3('no')} onClick={onKeyboardActivate(() => setQ3('no'))}>
                  না
                </button>
                <button type="button" className="big-choice-button" onPointerDown={() => setQ3('not_sure')} onClick={onKeyboardActivate(() => setQ3('not_sure'))}>
                  নিশ্চিত না
                </button>
              </div>
            </>
          )}
        </div>
      </main>
    );
  }

  if (phase === 'domain-intro' && (currentIntro || currentEncouragement)) {
    return (
      <main className="runner-shell">
        <div className="tr-card">
          {currentEncouragement && (
            <p lang="bn" className="encouragement-line">
              {currentEncouragement}
            </p>
          )}
          {currentIntro && (
            <p lang="bn" className="stimulus-text">
              {currentIntro.intro_text}
            </p>
          )}
          <button
            type="button"
            className="big-choice-button primary"
            onPointerDown={handleIntroContinue}
            onClick={onKeyboardActivate(handleIntroContinue)}
          >
            চলো শুরু করি (Continue)
          </button>
        </div>
      </main>
    );
  }

  if (phase === 'running' && currentItem && draft) {
    const response = draft.responses[currentItem.id] ?? emptyResponseDraft(currentItem);
    const progressPercent = Math.round(((currentIndex + 1) / items.length) * 100);
    return (
      <main className="runner-shell">
        <div className="progress-wrap">
          <div
            className="progress-track"
            role="progressbar"
            aria-valuenow={progressPercent}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div className="progress-fill" style={{ width: `${progressPercent}%` }} />
          </div>
          <p className="progress-indicator">
            {currentIndex + 1} / {items.length}
          </p>
        </div>
        <ItemScreen
          key={currentItem.id}
          item={currentItem}
          options={optionsByItem[currentItem.id] ?? []}
          response={response}
          onPatch={updateCurrentResponse}
          onFirstInteraction={handleFirstInteraction}
          onAdvance={goToNextItem}
        />
      </main>
    );
  }

  if (phase === 'ready-to-submit') {
    return (
      <main className="runner-shell">
        <div className="tr-card">
          <h1 lang="bn">সব প্রশ্নের উত্তর দেওয়া হয়েছে</h1>
          <p className="muted small" lang="en">All items answered. Submit when ready.</p>
          <button
            type="button"
            className="big-choice-button primary"
            disabled={!readyToSubmit}
            onPointerDown={() => void handleSubmit()}
            onClick={onKeyboardActivate(() => void handleSubmit())}
          >
            জমা দিন (Submit)
          </button>
        </div>
      </main>
    );
  }

  if (phase === 'submitting') {
    return (
      <main className="runner-shell">
        <div className="tr-card">
          <p className="muted" lang="bn">
            জমা দেওয়া হচ্ছে…
          </p>
          {uploadProgress && uploadProgress.total > 0 && (
            <p className="small" lang="bn">
              অডিও পাঠানো হচ্ছে: {uploadProgress.done} / {uploadProgress.total}
            </p>
          )}
        </div>
      </main>
    );
  }

  if (phase === 'submit-error') {
    return (
      <main className="runner-shell">
        <div className="tr-card">
          <h1 lang="bn">এখনো জমা হয়নি</h1>
          {/* The child is the one who has to act on this screen, so the
              reassurance and the instruction are in Bangla. The raw error
              string below is for the supervising teacher or researcher --
              it is a technical message, usually English, and is kept
              separate rather than dropped into the middle of a sentence a
              12-year-old is reading. */}
          <p className="error" lang="bn">
            তোমার উত্তর পাঠাতে সমস্যা হয়েছে। চিন্তা করো না — তোমার সব উত্তর এই ডিভাইসেই
            জমা আছে, কিছুই হারায়নি।
          </p>
          {isOnline ? (
            <p className="small" lang="bn">
              ইন্টারনেট সংযোগ ফিরে এসেছে। নিচের বোতামে আবার চাপ দাও। কাজ না হলে এই পেজটি
              রিফ্রেশ করো — রিফ্রেশ করলেও তোমার উত্তর মুছে যাবে না।
            </p>
          ) : (
            <p className="small" lang="bn">
              ইন্টারনেট সংযোগ নেই। ওয়াই-ফাই বা মোবাইল ডেটা আবার চালু করো, তারপর নিচের
              বোতামে চাপ দাও। সংযোগ ফিরে এলে এই পেজটি রিফ্রেশ করলেও চলবে।
            </p>
          )}
          <p className="muted small" lang="en">
            Could not send the answers: {error}. They are still saved on this device — nothing
            has been lost, and refreshing this tab is safe. Once the connection is back, press
            the button again or reload the page. Tell your teacher if this keeps happening.
          </p>
          <button
            type="button"
            className="big-choice-button primary"
            onPointerDown={() => void handleSubmit()}
            onClick={onKeyboardActivate(() => void handleSubmit())}
          >
            আবার জমা দাও <span lang="en">(Try again)</span>
          </button>
        </div>
      </main>
    );
  }

  // A finished session found on disk at load time that never reached the
  // server. Deliberately offers no "discard" path: this data exists nowhere
  // else, so the only way out is a successful submit.
  if (phase === 'submit-recovery') {
    return (
      <main className="runner-shell">
        <div className="tr-card">
          <h1 lang="bn">একটি পরীক্ষা পাঠানো বাকি আছে</h1>
          <p lang="bn">
            এই ডিভাইসে আগের একটি সম্পূর্ণ পরীক্ষা জমা আছে, যেটি এখনো পাঠানো যায়নি।
            কিছুই হারায়নি।
          </p>
          {isOnline ? (
            <p className="small" lang="bn">
              ইন্টারনেট সংযোগ আছে। এখন পাঠাতে নিচের বোতামে চাপ দাও।
            </p>
          ) : (
            <p className="error" lang="bn">
              ইন্টারনেট সংযোগ নেই। ওয়াই-ফাই বা মোবাইল ডেটা চালু করে নিচের বোতামে চাপ দাও।
            </p>
          )}
          <button
            type="button"
            className="big-choice-button primary"
            onPointerDown={() => void handleSubmit()}
            onClick={onKeyboardActivate(() => void handleSubmit())}
          >
            এখন পাঠাও
          </button>
          <p className="muted small" lang="en">
            A completed session is saved on this device and was never uploaded. Press the button
            to send it. Do not clear this site&apos;s browser data, and do not use private
            browsing, until it succeeds.
          </p>
        </div>
      </main>
    );
  }

  if (phase === 'complete' && draft) {
    return (
      <main className="runner-shell complete-screen">
        <div className="tr-card">
          <h1 lang="bn">🎉 ধন্যবাদ!</h1>
          <p lang="bn" className="stimulus-text">
            সব শেষ। তুমি খুব ভালো করেছ। অংশগ্রহণ করার জন্য অনেক ধন্যবাদ।
          </p>
          <p className="muted small" lang="en">Thank you — your answers have been submitted.</p>
          <p lang="en">Please tell your teacher this code so it can be written on your form:</p>
          <p className="assigned-code">{draft.assignedCode}</p>
          <a href="#/" className="big-choice-button primary home-link">
            হোমে ফিরে যাও <span lang="en">(Return home)</span>
          </a>
        </div>
      </main>
    );
  }

  // Defensive fallback: every real phase is handled above, so reaching here means
  // an unexpected state combination (e.g. 'running' with no current item). Show
  // something actionable instead of a blank screen.
  return (
    <main className="runner-shell">
      <div className="tr-card">
        <h1 lang="bn">কিছু একটা সমস্যা হয়েছে</h1>
        <p lang="bn">
          এখান থেকে পরীক্ষা চালিয়ে যাওয়া যাচ্ছে না। শিক্ষককে জানাও, অথবা পেজটি আবার চালু করো।
        </p>
        <p className="muted small" lang="en">
          The test could not continue from here. Please tell your teacher, or reload the page.
        </p>
      </div>
    </main>
  );
}

/**
 * One item's screen: plays instruction (then stimulus, if any) audio, keeps
 * the response control disabled until the relevant "ended" event has fired at
 * least once, offers replay controls per the item's flags, and renders
 * whichever response component the item's format calls for.
 */
function ItemScreen({
  item,
  options,
  response,
  onPatch,
  onFirstInteraction,
  onAdvance,
}: {
  item: PublicItem;
  options: PublicItemOption[];
  response: ResponseDraft;
  onPatch: (patch: Partial<ResponseDraft>) => void;
  onFirstInteraction: (pointerType: string) => void;
  onAdvance: () => void;
}) {
  const instructionRef = useRef<HTMLAudioElement>(null);
  const stimulusRef = useRef<HTMLAudioElement>(null);
  /**
   * Gate: has the instruction been satisfied for this item?
   *
   * SEEDED FROM THE PERSISTED PLAY COUNT. This was plain `useState(false)`,
   * and ItemScreen is keyed on item.id so it is guaranteed false after any
   * reload -- while `replayCountInstruction` survives in the draft. A resumed
   * item therefore demanded the instruction be heard (stimulusUnlocked false,
   * "আগে নির্দেশনা শুনে নাও") while playInstruction() refused to run because
   * the instruction had "already been played". Nothing could open that gate.
   * Observed in the field on item 2.2.0 after a dropped connection.
   */
  const [instructionDone, setInstructionDone] = useState(
    () => (response.replayCountInstruction ?? 0) > 0,
  );
  /**
   * Has each clip actually SOUNDED during this mount? A reload resets these,
   * which is precisely what makes them the right test for "has this child
   * heard it", as distinct from the persisted "has it ever been played".
   */
  const [heardInstruction, setHeardInstruction] = useState(false);
  const [heardStimulus, setHeardStimulus] = useState(false);
  /**
   * One forced replay per clip per item, for a participant who was
   * interrupted with their play budget already spent. Booked to
   * technicalRetryCount -- the existing field for forced, non-voluntary
   * replays -- so replay_count_* stays a clean measure of voluntary
   * re-listening and is not inflated by dropped calls.
   */
  const [retryUsedInstruction, setRetryUsedInstruction] = useState(false);
  const [retryUsedStimulus, setRetryUsedStimulus] = useState(false);
  const [instructionSignedUrl, setInstructionSignedUrl] = useState<string | null>(null);
  const [stimulusSignedUrl, setStimulusSignedUrl] = useState<string | null>(null);
  /** Audio this item declares but that could not be loaded. Surfaced on screen
   * rather than swallowed: a path that points at nothing leaves the item
   * permanently un-answerable (the gate never opens), so a supervising
   * researcher has to be able to see WHY without opening a console. */
  const [audioFailures, setAudioFailures] = useState<string[]>([]);
  /** Two-step arming for the supervisor skip below. */
  const [skipArmed, setSkipArmed] = useState(false);

  // The relevant "stimulus end" anchor is the stimulus audio if the item has
  // one, otherwise the instruction audio itself (see design doc section 2).
  const hasInstruction = !!item.instruction_audio_path;
  const hasStimulus = !!item.stimulus_audio_path;
  const disabled = response.stimulusFirstEndClientTs == null;

  /**
   * Re-sign-and-retry budget per clip, per item.
   *
   * A single `error` event used to latch an item as permanently broken: the
   * banner appeared, and because the response controls only unlock on the
   * audio's `ended` event, the item became UNANSWERABLE with no way back —
   * in a real session that is a lost participant, not an inconvenience.
   *
   * Observed on iOS Safari at item 2.5.0 (the largest instruction clip in the
   * bank, 586 KB, alongside a second clip on the same screen): the server logs
   * show BOTH files fetched to completion, HTTP 206, full Content-Length —
   * twice — and Safari fired `error` on both elements anyway. A retry against
   * a freshly-signed URL is the cheap, correct response to a transient decode
   * or media-resource failure, and the logs show it would have succeeded.
   */
  const MAX_AUDIO_RETRIES = 2;
  const audioRetriesRef = useRef<{ instruction: number; stimulus: number }>({
    instruction: 0,
    stimulus: 0,
  });

  useEffect(() => {
    let cancelled = false;
    audioRetriesRef.current = { instruction: 0, stimulus: 0 };
    (async () => {
      const failures: string[] = [];
      if (item.instruction_audio_path) {
        try {
          const url = await signedItemAudioUrl(item.instruction_audio_path);
          if (!cancelled) setInstructionSignedUrl(url);
        } catch {
          failures.push(`instruction audio — ${item.instruction_audio_path} (could not be signed)`);
        }
      }
      if (item.stimulus_audio_path) {
        try {
          const url = await signedItemAudioUrl(item.stimulus_audio_path);
          if (!cancelled) setStimulusSignedUrl(url);
        } catch {
          failures.push(`question audio — ${item.stimulus_audio_path} (could not be signed)`);
        }
      }
      if (!cancelled) setAudioFailures(failures);
    })();
    return () => {
      cancelled = true;
    };
  }, [item.id, item.instruction_audio_path, item.stimulus_audio_path]);

  function audioLabel(which: 'instruction' | 'stimulus') {
    return which === 'instruction' ? 'instruction audio' : 'question audio';
  }
  function audioPath(which: 'instruction' | 'stimulus') {
    return which === 'instruction' ? item.instruction_audio_path : item.stimulus_audio_path;
  }

  /**
   * A clip loaded successfully — drop any earlier complaint about it.
   * Without this a transient failure stays on screen for the rest of the item
   * even once the audio is demonstrably working.
   */
  function clearAudioFailure(which: 'instruction' | 'stimulus') {
    const prefix = `${audioLabel(which)} — `;
    setAudioFailures((prev) => {
      const next = prev.filter((f) => !f.startsWith(prefix));
      return next.length === prev.length ? prev : next;
    });
  }

  /** A signed URL can resolve and the file still fail to load or decode. Retry
   * against a fresh signature before declaring the item broken. */
  async function handleAudioError(which: 'instruction' | 'stimulus') {
    // Release the play lock, or a clip that fails mid-load leaves every other
    // control disabled.
    setPlaying(null);
    const path = audioPath(which);
    if (!path) return;

    const used = audioRetriesRef.current[which];
    if (used < MAX_AUDIO_RETRIES) {
      audioRetriesRef.current[which] = used + 1;
      try {
        // A fresh signature is a genuinely different URL (the token embeds its
        // issued-at), so React re-renders `src` and the element reloads.
        const fresh = await signedItemAudioUrl(path);
        if (which === 'instruction') setInstructionSignedUrl(fresh);
        else setStimulusSignedUrl(fresh);
        return;
      } catch {
        // Signing itself failed — fall through and report.
      }
    }

    const entry = `${audioLabel(which)} — ${path} (unplayable after ${used + 1} attempt${
      used === 0 ? '' : 's'
    })`;
    setAudioFailures((prev) => (prev.includes(entry) ? prev : [...prev, entry]));
  }

  // ROBUSTNESS: this instrument is audio-first by design, and every published
  // item is expected to carry instruction audio (the activation guard only
  // WARNS about a missing one, per src/lib/itemValidation.ts, so it is
  // possible in principle). Without this effect, an item with NEITHER
  // instruction nor stimulus audio would never fire an `ended` event and the
  // response controls would stay disabled forever. See PHASE_2_REPORT.md.
  useEffect(() => {
    if (!hasInstruction) {
      setInstructionDone(true);
      if (!hasStimulus) {
        const now = performance.now();
        onPatch({ stimulusFirstEndClientTs: now, stimulusLastEndClientTs: now });
      }
    }
    // Deliberately keyed on item.id only: this should run once when a NEW
    // item is shown, not on every onPatch-triggered re-render of the same item.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.id, hasInstruction, hasStimulus]);

  const maxPlays = maxAudioPlays(item);

  function markStimulusEnded() {
    // Once the participant has committed an answer, the anchors are history and
    // must not move. A replay that FINISHES after the response used to overwrite
    // stimulusLastEndClientTs with a timestamp LATER than responseClientTs,
    // leaving the stored latency (computed correctly at response time) and the
    // raw anchors mutually contradictory -- recomputing from the anchors gave a
    // negative latency. Observed once in the pilot: item 2.3.1, -1665 ms.
    if (response.hasAnswered) return;
    const now = performance.now();
    onPatch({
      stimulusFirstEndClientTs: response.stimulusFirstEndClientTs ?? now,
      stimulusLastEndClientTs: now,
    });
  }

  function handleInstructionEnded() {
    setPlaying(null);
    setInstructionDone(true);
    // Set on `ended`, not on play(), so an interrupted clip still counts as
    // outstanding and keeps its play control on screen.
    setHeardInstruction(true);
    // No auto-chain into the stimulus. The instruction must be HEARD, and only
    // then does the stimulus become playable as a separate, deliberate press
    // -- see the two-step buttons below. This matters most where the stimulus
    // is a one-shot: 4.2's word is on screen for 1.5s and Domain 1's span is
    // a single play, so a stimulus that started while the child was still
    // listening to the instruction would be wasted.
    if (!hasStimulus) markStimulusEnded();
  }

  function handleStimulusEnded() {
    setPlaying(null);
    setHeardStimulus(true);
    markStimulusEnded();
  }

  /**
   * The OS paused this element without the browser ever firing `ended` or
   * `error` -- a phone call is the classic real-world cause, and an
   * unreliable mobile connection can produce the same thing if the browser
   * simply gives up buffering rather than raising an error.
   *
   * Without this handler `playing` never clears: reaching the end of a clip
   * ALSO fires `pause` immediately before `ended` (that ordering is part of
   * the HTML spec, not a browser quirk), so clearing it here is safe for a
   * normal completion too -- handleInstructionEnded/handleStimulusEnded don't
   * depend on `playing` still being set when they run a moment later.
   *
   * This is the SAME failure the reload path already fixes (instructionDone
   * seeded from the persisted play count, canPlayInstruction/canPlayStimulus
   * offering a forced retry), but it closes the gap where the tab survives
   * the interruption and no reload ever happens: without this, `audioLocked`
   * stayed true until the page was reloaded, locking the OTHER clip, the
   * microphone and every replay button for an item that never even failed --
   * it just never got a chance to say it was done.
   */
  function handleAudioPause(which: 'instruction' | 'stimulus') {
    setPlaying((cur) => (cur === which ? null : cur));
  }

  // Every actual playback counts toward the cap, including the first -- audio
  // never autoplays, so there is no implicit free play to reserve budget for.
  // Instruction and stimulus have SEPARATE budgets of the same size: Domain 1
  // gets maxPlays = 1 for each, every other domain MAX_ITEM_AUDIO_PLAYS (3).
  const instructionReplaysLeft = hasInstruction && (response.replayCountInstruction ?? 0) < maxPlays;
  const stimulusReplaysLeft = hasStimulus && (response.replayCountStimulus ?? 0) < maxPlays;

  // Two-step audio gate. Instruction (if any) must finish before the stimulus
  // can be started; the stimulus is what unlocks the response controls.
  const instructionPlayed = (response.replayCountInstruction ?? 0) > 0;
  const stimulusPlayed = (response.replayCountStimulus ?? 0) > 0;
  /** The stimulus stays locked until the instruction has been heard through. */
  const stimulusUnlocked = !hasInstruction || instructionDone;

  /**
   * A play is COUNTED when it starts; the anchor is only written when the clip
   * ENDS. An interruption between the two -- a phone call, the tab suspending,
   * a reload -- left the item counted-as-played with no anchor, which hid the
   * primary button (it requires !stimulusPlayed), hid the replay button (it
   * requires the anchor) and kept the response area disabled. The item became
   * permanently unanswerable with no control on screen at all. Observed in the
   * field on item 3.1.1.
   *
   * INVARIANT, enforced by the conditions below: while an item is not yet
   * answerable there is ALWAYS a visible control that plays its stimulus.
   */
  const stimulusNeedsAnchor = hasStimulus && response.stimulusFirstEndClientTs == null;
  /** Counted as played, but this child has not actually heard it this time. */
  const instructionOutstanding = hasInstruction && instructionPlayed && !heardInstruction;
  const stimulusOutstanding = hasStimulus && stimulusPlayed && (!heardStimulus || stimulusNeedsAnchor);
  /** Budget spent and still outstanding: the one free forced replay applies. */
  const instructionRetryAvailable =
    instructionOutstanding && !instructionReplaysLeft && !retryUsedInstruction;
  const stimulusRetryAvailable = stimulusOutstanding && !stimulusReplaysLeft && !retryUsedStimulus;
  /** Is there any path by which this clip can sound right now? Buttons are
   *  rendered on this, so a control is never shown that would do nothing. */
  const canPlayInstruction = instructionReplaysLeft || instructionRetryAvailable;
  const canPlayStimulus = stimulusReplaysLeft || stimulusRetryAvailable;

  /**
   * Only one clip may sound at a time, and nothing new may start while one is
   * running. Two clips overlapping would make both unintelligible, and a
   * recording started over playback captures the item's own audio through the
   * speaker — which then reaches a researcher as if the child had said it.
   */
  const [playing, setPlaying] = useState<'instruction' | 'stimulus' | null>(null);
  /** True while AUDIO_RECORD has the mic live -- see the audioLocked note. */
  const [recording, setRecording] = useState(false);
  /** Nothing may play while recording, and nothing may record while playing. */
  const audioLocked = playing !== null || recording;

  /** Every play() goes through here, so the mutual exclusion cannot be bypassed. */
  function startClip(which: 'instruction' | 'stimulus') {
    if (audioLocked) return false;
    const el = which === 'instruction' ? instructionRef.current : stimulusRef.current;
    if (!el) return false;
    setPlaying(which);
    el.play().catch((err: unknown) => {
      setPlaying(null);
      // NotAllowedError is the browser's autoplay/gesture policy, not a broken
      // file — reporting it as "unplayable" would send a researcher hunting a
      // storage problem that does not exist. Every other rejection (decode
      // failure, aborted load, unsupported source) goes through the normal
      // retry-then-report path.
      const name = err instanceof Error ? err.name : '';
      if (name === 'NotAllowedError' || name === 'AbortError') return;
      void handleAudioError(which);
    });
    return true;
  }

  /**
   * One entry point per clip, for both the first play and every replay.
   *
   * These were four functions -- play/replay per clip -- each with its own
   * guard, and the first-play guards (`if (instructionPlayed) return`) are what
   * made a resumed item unrecoverable. Collapsing them means a single rule
   * decides both whether a clip may sound and which counter it is booked to,
   * so the two can no longer disagree.
   *
   * Booking: the voluntary replay counter while budget remains, otherwise the
   * single forced technicalRetryCount play that rescues an interrupted
   * participant. A dropped call must never look like a child choosing to
   * listen again.
   */
  function playInstruction() {
    if (audioLocked) return;
    if (instructionReplaysLeft) {
      if (startClip('instruction')) {
        onPatch({ replayCountInstruction: (response.replayCountInstruction ?? 0) + 1 });
      }
      return;
    }
    if (instructionRetryAvailable && startClip('instruction')) {
      setRetryUsedInstruction(true);
      onPatch({ technicalRetryCount: (response.technicalRetryCount ?? 0) + 1 });
    }
  }

  function playStimulus() {
    if (!stimulusUnlocked || audioLocked) return;
    if (stimulusReplaysLeft) {
      if (startClip('stimulus')) {
        onPatch({ replayCountStimulus: (response.replayCountStimulus ?? 0) + 1 });
      }
      return;
    }
    if (stimulusRetryAvailable && startClip('stimulus')) {
      setRetryUsedStimulus(true);
      onPatch({ technicalRetryCount: (response.technicalRetryCount ?? 0) + 1 });
    }
  }

  /**
   * `!recording` is load-bearing. A participant could press Next with the mic
   * still live: ItemScreen unmounted, AudioRecord's cleanup stopped the stream
   * TRACKS without calling MediaRecorder.stop(), and the recorder then fired
   * onstop having never delivered a chunk -- producing a 0-byte blob with a
   * plausible duration_ms. Eight such recordings reached the database across
   * six participants before this guard existed.
   */
  const canAdvance = (response.skipped || (response.hasAnswered && hasRealAnswer(response))) && !recording;

  // Demo items (item_code ending ".0" -- see isDemoItem) get an immediate
  // right/wrong reveal before advancing -- real items never do, and never
  // carry an answer key the client can see at all (practice_correct_answer
  // is NULL for every non-demo item). The "Next" press does double duty:
  // first press reveals feedback, second press actually advances.
  const isDemo = isDemoItem(item);
  const [practiceRevealed, setPracticeRevealed] = useState(false);
  useEffect(() => {
    setPracticeRevealed(false);
  }, [item.id]);

  // Three kinds of demo item, because "was that right?" isn't answerable the
  // same way for all of them:
  //   - a tapped/typed answer with a key -> compare and say right/wrong
  //   - AUDIO_RECORD -> we cannot judge speech, so just show the expected
  //     answer as a neutral reference next to what they recorded
  //   - no answer key at all (self-report demos like 3.2.0) -> nothing to
  //     check, so skip the reveal step entirely and just advance
  const demoAnswer = isDemo ? item.practice_correct_answer : null;
  const demoIsAudio = item.response_format === 'AUDIO_RECORD';
  const demoChecks = isDemo && demoAnswer != null && !demoIsAudio;
  const practiceCorrect = demoChecks
    ? (response.typedValue ?? response.selectedOptionKey ?? '').trim() === demoAnswer.trim()
    : null;
  const demoRevealPending = isDemo && demoAnswer != null && !practiceRevealed;

  /**
   * The ONLY route from one item to the next.
   *
   * The button's `disabled` attribute is a visual affordance, not a guarantee:
   * a fast double-tap can land a second pointerdown in the window before React
   * has re-rendered the freshly-mounted next item's button as disabled, which
   * skipped an item outright. So the rule is enforced here, in logic, and the
   * advance is made idempotent per item — `advancedRef` lives on an ItemScreen
   * that is keyed by item id, so it resets on its own for each new item and
   * one item can never advance twice.
   */
  const advancedRef = useRef(false);

  function handleNext() {
    if (!canAdvance || advancedRef.current) return;
    if (demoRevealPending) {
      setPracticeRevealed(true);
      return;
    }
    advancedRef.current = true;
    onAdvance();
  }

  const sharedProps: ResponseProps = {
    item,
    options,
    disabled,
    hasAnswered: response.hasAnswered,
    audioBusy: playing !== null,
    onFirstInteraction,
  };

  return (
    <div className="item-screen">
      {/* FLASH_JUDGMENT manages its own display of stimulus_text (shown briefly,
          then hidden before the response buttons appear) -- showing it here
          too would defeat the whole point of the format. */}
      {item.stimulus_text && item.response_format !== 'FLASH_JUDGMENT' && (
        <p lang="bn" className="stimulus-text">
          {item.stimulus_text}
        </p>
      )}

      {/* preload="none": an item can carry TWO clips, and iOS Safari was
          eagerly buffering and decoding both the moment the screen mounted.
          On 2.5.0 (586 KB instruction + a second clip) that ended with Safari
          firing `error` on both elements despite the server having delivered
          every byte of both (HTTP 206, full Content-Length, twice). Loading
          lazily — inside the user gesture that calls play(), which is the path
          iOS actually supports — removes the concurrent decode entirely, and
          spares mobile data for clips the participant never replays. */}
      {instructionSignedUrl && (
        <audio
          ref={instructionRef}
          src={instructionSignedUrl}
          preload="none"
          onEnded={handleInstructionEnded}
          onPause={() => handleAudioPause('instruction')}
          onCanPlay={() => clearAudioFailure('instruction')}
          onError={() => void handleAudioError('instruction')}
        />
      )}
      {stimulusSignedUrl && (
        <audio
          ref={stimulusRef}
          src={stimulusSignedUrl}
          preload="none"
          onEnded={handleStimulusEnded}
          onPause={() => handleAudioPause('stimulus')}
          onCanPlay={() => clearAudioFailure('stimulus')}
          onError={() => void handleAudioError('stimulus')}
        />
      )}

      {audioFailures.length > 0 && (
        <div className="audio-failure" role="alert">
          <p lang="bn">
            ⚠️ এই প্রশ্নের অডিও চালু করা যাচ্ছে না। শিক্ষক বা গবেষককে জানাও।
          </p>
          <p className="small">
            Audio failed to load for <code>{item.item_code}</code> — this item cannot be answered
            until it is fixed. Researcher: check the paths below in the Item Bank Editor.
          </p>
          <ul className="small">
            {audioFailures.map((f) => (
              <li key={f}>
                <code>{f}</code>
              </li>
            ))}
          </ul>

          {/* SUPERVISOR ESCAPE.
              Without it, an item whose audio will not play ends the session:
              the response area never unlocks, Next never enables, and since
              advancing is the only route the remaining ~40 minutes are
              unreachable — with nothing stored server-side, so the whole
              sitting is lost rather than one item.

              Deliberately reachable ONLY from inside this banner, which only
              renders after playback has actually failed and the retry budget
              is spent. A child cannot use it to skip an item they merely find
              hard. Two steps, because a single tap on a screen a frustrated
              child is already poking at is not a decision.

              No anchors are written: the stimulus genuinely never played, so
              the row submits with null timings and null answer, which is the
              honest record of what happened. */}
          {response.skipped ? (
            <p className="small" lang="bn">
              এই প্রশ্নটি বাদ দেওয়া হয়েছে। "পরবর্তী" বোতামে চাপ দাও।
            </p>
          ) : skipArmed ? (
            <div>
              <p className="small">
                Researcher: this records the item as presented but unanswered and lets the
                participant continue. It cannot be undone in this session.
              </p>
              <button
                type="button"
                className="replay-button primary"
                onPointerDown={() => onPatch({ skipped: true })}
                onClick={onKeyboardActivate(() => onPatch({ skipped: true }))}
              >
                Skip this item and continue
              </button>{' '}
              <button
                type="button"
                className="replay-button"
                onPointerDown={() => setSkipArmed(false)}
                onClick={onKeyboardActivate(() => setSkipArmed(false))}
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="replay-button"
              onPointerDown={() => setSkipArmed(true)}
              onClick={onKeyboardActivate(() => setSkipArmed(true))}
            >
              Researcher: skip this item…
            </button>
          )}
        </div>
      )}

      {/* Step 1: the instruction, on its own. Nothing else is offered until
          it has been heard through. */}
      {hasInstruction && !instructionDone && canPlayInstruction && (
        <div className="replay-row">
          <button
            type="button"
            className="replay-button primary"
            disabled={audioLocked}
            onPointerDown={playInstruction}
            onClick={onKeyboardActivate(playInstruction)}
          >
            🔊 নির্দেশনা শুনুন <span lang="en">(Play instructions)</span>
          </button>
        </div>
      )}

      {/* Step 2: the stimulus, enabled only once the instruction is done. */}
      {hasStimulus && stimulusNeedsAnchor && canPlayStimulus && (
        <div className="replay-row">
          <button
            type="button"
            className="replay-button primary"
            disabled={!stimulusUnlocked || audioLocked}
            onPointerDown={playStimulus}
            onClick={onKeyboardActivate(playStimulus)}
          >
            🔊 প্রশ্নের অডিও শুনুন <span lang="en">(Play question)</span>
          </button>
          {!stimulusUnlocked && (
            <span className="small muted" lang="bn">
              আগে নির্দেশনা শুনে নাও
            </span>
          )}
        </div>
      )}

      <div className="replay-row">
        {!disabled && hasInstruction && item.is_instruction_replayable && instructionDone && canPlayInstruction && (
          <button
            type="button"
            className="replay-button"
            disabled={audioLocked}
            onPointerDown={playInstruction}
            onClick={onKeyboardActivate(playInstruction)}
          >
            🔊 নির্দেশনা আবার শুনুন
          </button>
        )}
        {hasStimulus &&
          item.is_stimulus_replayable === true &&
          response.stimulusFirstEndClientTs != null &&
          canPlayStimulus && (
            <button
              type="button"
              className="replay-button"
              disabled={audioLocked}
              onPointerDown={playStimulus}
              onClick={onKeyboardActivate(playStimulus)}
            >
              🔊 আবার শুনুন
            </button>
          )}
      </div>

      <div className={disabled ? 'response-area disabled' : 'response-area'}>
        {renderResponseComponent(item, response, sharedProps, onPatch, setRecording)}
      </div>

      {isDemo && practiceRevealed && demoAnswer != null && (
        <div
          className={
            !demoChecks
              ? 'practice-feedback neutral'
              : practiceCorrect
                ? 'practice-feedback correct'
                : 'practice-feedback incorrect'
          }
        >
          {!demoChecks ? (
            <p lang="bn">
              প্রত্যাশিত উত্তর ছিল: <strong>{demoAnswer}</strong>
            </p>
          ) : practiceCorrect ? (
            <p lang="bn">✓ সঠিক হয়েছে!</p>
          ) : (
            <p lang="bn">
              এটি ঠিক হয়নি। সঠিক উত্তর ছিল: <strong>{demoAnswer}</strong>
            </p>
          )}
        </div>
      )}

      <button
        type="button"
        className="next-button"
        disabled={!canAdvance}
        onPointerDown={handleNext}
        onClick={onKeyboardActivate(handleNext)}
      >
        {demoRevealPending ? 'উত্তর দেখুন' : 'পরবর্তী'}
      </button>

      {/* A greyed Next on a freshly-loaded item reads as "stuck" unless it
          says why. Only shown once the audio gate is open, so it never
          competes with the "listen first" instruction above. */}
      {recording ? (
        <p className="small next-hint" lang="bn">
          রেকর্ডিং চলছে — আগে "থামাও" বোতামে চাপ দাও
        </p>
      ) : (
        !canAdvance &&
        !disabled && (
          <p className="small muted next-hint" lang="bn">
            উত্তর দিলে "পরবর্তী" বাটন চালু হবে
          </p>
        )
      )}
    </div>
  );
}

function renderResponseComponent(
  item: PublicItem,
  response: ResponseDraft,
  shared: ResponseProps,
  onPatch: (patch: Partial<ResponseDraft>) => void,
  onRecordingChange: (recording: boolean) => void,
) {
  switch (item.response_format) {
    case 'MCQ_TAP':
      return (
        <McqTap {...shared} value={response.selectedOptionKey} onChange={(k) => onPatch({ selectedOptionKey: k })} />
      );
    case 'BINARY_TAP':
      return (
        <BinaryTap {...shared} value={response.selectedOptionKey} onChange={(k) => onPatch({ selectedOptionKey: k })} />
      );
    case 'TRI_TAP':
      return (
        <TriTap {...shared} value={response.selectedOptionKey} onChange={(k) => onPatch({ selectedOptionKey: k })} />
      );
    case 'LIKERT_5':
      return (
        <Likert5 {...shared} value={response.selectedOptionKey} onChange={(k) => onPatch({ selectedOptionKey: k })} />
      );
    case 'NUMERIC_KEYPAD':
      return (
        <NumericKeypad {...shared} value={response.typedValue} onChange={(v) => onPatch({ typedValue: v })} />
      );
    case 'AUDIO_RECORD':
      return (
        <AudioRecord
          {...shared}
          onRecordingChange={onRecordingChange}
          blob={response.audioBlob}
          mimeType={response.audioMimeType}
          durationMs={response.audioDurationMs}
          onRecorded={(blob, mimeType, durationMs) =>
            onPatch({ audioBlob: blob, audioMimeType: mimeType, audioDurationMs: durationMs })
          }
        />
      );
    case 'FLASH_JUDGMENT':
      return (
        <FlashJudgment
          {...shared}
          value={response.selectedOptionKey}
          onChange={(k) => onPatch({ selectedOptionKey: k })}
        />
      );
    case 'LETTER_SPAN':
      return (
        <LetterSpan {...shared} value={response.typedValue} onChange={(v) => onPatch({ typedValue: v })} />
      );
    default:
      return <p className="error">Unknown response format: {item.response_format}</p>;
  }
}
