// Debug recorder for the events an input method sends to the IME bridge textarea. The real input
// method cannot be driven from a test, so this shows what it does. Off unless
// `localStorage['bbarit.imeTrace'] = '1'`; then `window.__imeTrace` holds the last events.
//
// Typed text stays out of it: only a lone Hangul letter (jamo) is written down, a single syllable as
// `<syllable>`, anything else as its length. Nothing is stored or sent.

import { isHangul } from './imeEscape';
import { isLoneJamo } from './heldJamo';

export const IME_TRACE_KEY = 'bbarit.imeTrace';
const MAX_EVENTS = 200;

export interface ImeTraceEvent {
  /** Milliseconds, only for differences. */
  t: number;
  type: string;
  inputType?: string;
  data?: string;
  key?: string;
  keyCode?: number;
  isComposing?: boolean;
  /** The field before our handlers saw the event. */
  valueLength: number;
  valueIsJamo: boolean;
  selection: [number | null, number | null];
  targetRanges?: number;
}

const redact = (text: string): string => {
  if (text === '' || (text.length === 1 && isLoneJamo(text))) return text;
  return text.length === 1 && isHangul(text) ? '<syllable>' : `<${text.length}>`;
};

const isOn = (): boolean => {
  try { return localStorage.getItem(IME_TRACE_KEY) === '1'; } catch { return false; }
};

const EVENTS = ['keydown', 'beforeinput', 'input', 'compositionstart', 'compositionupdate', 'compositionend', 'focus', 'blur'];

/** Returns the function that detaches the recorder. */
export function attachImeTrace(el: HTMLTextAreaElement): () => void {
  const record = (e: Event) => {
    if (!isOn()) return;
    const ev = e as Event & Partial<Pick<InputEvent, 'inputType' | 'data' | 'isComposing' | 'getTargetRanges'>> & { key?: string; keyCode?: number };
    const entry: ImeTraceEvent = {
      t: Math.round(performance.now()),
      type: e.type,
      valueLength: el.value.length,
      valueIsJamo: isLoneJamo(el.value),
      selection: [el.selectionStart, el.selectionEnd],
    };
    if (ev.inputType !== undefined) entry.inputType = ev.inputType;
    if (typeof ev.data === 'string') entry.data = redact(ev.data);
    if (ev.key !== undefined) {
      entry.key = ev.key.length > 1 ? ev.key : redact(ev.key) === ev.key ? ev.key : '<1>';
      // The code of a printable key would tell which one it was.
      if (ev.key.length > 1 || ev.keyCode === 229) entry.keyCode = ev.keyCode;
    }
    if (ev.isComposing !== undefined) entry.isComposing = ev.isComposing;
    if (e.type === 'beforeinput' && ev.getTargetRanges) entry.targetRanges = ev.getTargetRanges().length;
    const w = window as unknown as { __imeTrace?: ImeTraceEvent[] };
    const log = (w.__imeTrace ??= []);
    log.push(entry);
    if (log.length > MAX_EVENTS) log.splice(0, log.length - MAX_EVENTS);
  };
  for (const type of EVENTS) el.addEventListener(type, record, true);
  return () => { for (const type of EVENTS) el.removeEventListener(type, record, true); };
}
