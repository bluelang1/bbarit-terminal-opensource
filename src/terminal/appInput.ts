// The input gate as App uses it. A forced write goes past an open dialog and may answer it, so
// automatic approval stays away from the tab for a while (recentAnswer.ts). Its own key press does
// not come through here.
import { queueAutoInput as queue, type AutoInputOptions, type AutoInputResult } from './inputGate';
import { noteAnswer } from './recentAnswer';

export async function queueAutoInput(terminalId: string, text: string, opts: AutoInputOptions): Promise<AutoInputResult> {
  if (!opts.force) return queue(terminalId, text, opts);
  noteAnswer(terminalId);
  const result = await queue(terminalId, text, opts);
  // It may have waited for its turn.
  if (result.ok) noteAnswer(terminalId);
  return result;
}
