// Answers to a dialog that the input gate does not count as typing: a click that went to the program
// in the terminal, and a write that was forced past an open dialog. For automatic approval they are
// the same as a key press.
const lastAt = new Map<string, number>();
const counts = new Map<string, number>();

export function noteAnswer(terminalId: string): void {
  lastAt.set(terminalId, Date.now());
  counts.set(terminalId, answerCount(terminalId) + 1);
}

/** Only grows, also after `dropAnswer`: a count from before that never comes back. */
export function answerCount(terminalId: string): number {
  return counts.get(terminalId) ?? 0;
}

/** 0: never. */
export function lastAnswerAt(terminalId: string): number {
  return lastAt.get(terminalId) ?? 0;
}

export function dropAnswer(terminalId: string): void {
  lastAt.delete(terminalId);
}
