// A click on a row of the History tab (prompt panel): the prompt is typed again into its tab.
import { isHeldByInputBox, queueAutoInput } from './inputGate';

/** Why nothing was sent, for the toast: `terminal.historyResend.<this>` in the locale files. */
export type ResendRefusal = 'textInBox' | 'notNow';

/**
 * Not queueButtonInput: forced input goes into a permission dialog, too, also into one that opens between
 * the text and its Enter. The person who clicked waits for an answer, so text that is known to be in the
 * input box refuses this at once. `allowed`: may a row be sent to the tab now (historyResendBlock)?
 */
export async function resendPrompt(terminalId: string, text: string, allowed: () => boolean): Promise<ResendRefusal | null> {
  const opts = { source: 'button', origin: 'own', submit: true, quietMs: 0, maxWaitMs: 0, stillWanted: allowed } as const;
  const res = await queueAutoInput(terminalId, text, opts);
  // Unsent: it is in the box, and the gate presses its Enter when the dialog is answered.
  if (res.ok || res.unsent) return null;
  // The person's own Ctrl+C.
  if (res.reason === 'cancelled' && allowed()) return null;
  // Not in the box: other automatic input that has waited there goes first.
  return res.reason === 'typing' && isHeldByInputBox(terminalId, text, opts) ? 'textInBox' : 'notNow';
}
