// `term write` and `agent send` of bbarit-ctl. The bridge cuts one request after 5 seconds (mcp-bridge,
// execute_js.rs), whatever time ctl allows, and whoever got no answer sends the text again. So the answer
// comes before that, and text that was called "not sent" is not typed later. docs/AGENT_INPUT_GATE.md
import { queueAutoInput } from './appInput';
import { hasInputWriter, isHeldByInputBox, isSubmitKeyElsewhere, type AutoInputOptions, type AutoInputResult } from './inputGate';

/** From the start of the request. Longer than the 3 seconds in which nobody may have typed. */
export const CTL_REPLY_MS = 4_000;

export type CtlInputReply =
  /** `note`: it is being typed, and its Enter should follow. */
  | { ok: true; note?: string }
  | { ok: false; error: string; reason: Extract<AutoInputResult, { ok: false }>['reason'] };

const BUSY = 'user is typing, or other automatic input goes first: nothing was sent, try again';
const NOT_STARTED = 'the terminal of this tab has not started yet: nothing was sent. Open the tab in the app, then try again';
const inBox = (isForced: boolean) => (
  'text that was not sent may be in the input box of this tab: nothing was sent. Send or delete that text, or press "The input box is empty" below the terminal'
  + (isForced ? '' : ', or use --force to send it along')
);

const OTHER_WINDOW = 'this tab is open in another window, and the key that sends in its Claude Code cannot be pressed from here';

/** `spentMs`: how much of the time is gone already. */
export async function queueCtlInput(terminalId: string, text: string, opts: AutoInputOptions, spentMs = 0): Promise<CtlInputReply> {
  const isHeld = () => isHeldByInputBox(terminalId, text, opts);
  const isStarted = () => hasInputWriter(terminalId, opts);
  const isElsewhere = () => opts.submit !== false && isStarted() && isSubmitKeyElsewhere(terminalId);
  const refused = (): CtlInputReply => {
    if (isElsewhere()) return { ok: false, reason: 'elsewhere', error: `${OTHER_WINDOW}: nothing was sent. Bring the tab back to the main window, then try again` };
    if (isHeld()) return { ok: false, reason: 'typing', error: inBox(!!opts.force) };
    return isStarted() ? { ok: false, reason: 'typing', error: BUSY } : { ok: false, reason: 'no-writer', error: NOT_STARTED };
  };
  // Forced input waits in the gate itself, and only for the text of a guest.
  if (isElsewhere() || (opts.force && isHeld())) return refused();
  const leftMs = Math.max(0, CTL_REPLY_MS - spentMs);
  const startedAt = Date.now();
  let isWriting = false;
  let isGivenUp = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cut = new Promise<null>((resolve) => {
    timer = setTimeout(() => { isGivenUp = !isWriting; resolve(null); }, leftMs);
  });
  // In a covered window the timer may be late: the clock counts as well.
  const isTooLate = () => { isGivenUp ||= Date.now() - startedAt >= leftMs; return isGivenUp; };
  // Asked right before it is written, and all the time while it waits for the box: that wait ends at once.
  const res = await Promise.race([cut, queueAutoInput(terminalId, text, {
    ...opts, maxWaitMs: CTL_REPLY_MS, stillWanted: () => !isTooLate() && (!!opts.force || !isHeld()), onWriting: () => { isWriting = true; },
  })]);
  clearTimeout(timer);
  if (!res) {
    return isWriting
      ? { ok: true, note: 'the text is being typed, and its Enter should follow in a few seconds: do not send it again, check the tab' } : refused();
  }
  if (res.ok) return { ok: true };
  if (!res.written && (res.reason === 'typing' || res.reason === 'elsewhere' || (res.reason === 'cancelled' && (isGivenUp || isHeld())))) return refused();
  if (res.written && !res.unsent) {
    const why = res.reason === 'elsewhere' ? OTHER_WINDOW : res.reason === 'typing' ? 'text of a guest is in the input box, too' : res.reason;
    return { ok: false, reason: res.reason, error: `the text was typed, but Enter was not pressed: ${why}. It may still be in the input box: do not send it again` };
  }
  if (res.reason !== 'blocked') return { ok: false, reason: res.reason, error: `terminal not writable: ${res.reason}` };
  return {
    ok: false, reason: 'blocked',
    error: res.unsent
      ? 'agent is waiting for input; the text was typed but Enter was not pressed yet (it waits in the input box and is submitted once the prompt is answered: do not send it again)'
      : 'agent is waiting for input',
  };
}
