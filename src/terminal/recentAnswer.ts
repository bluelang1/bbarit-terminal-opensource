// Answers to a dialog that the input gate does not count as typing: a click that went to the program
// in the terminal, and a write that was forced past an open dialog. Automatic approval stays away
// for as long as it does after a key press.
import { QUIET_MS } from './inputGate';

const lastAt = new Map<string, number>();

export function noteAnswer(terminalId: string): void {
  lastAt.set(terminalId, Date.now());
}

export function hasRecentAnswer(terminalId: string): boolean {
  return Date.now() - (lastAt.get(terminalId) ?? -Infinity) < QUIET_MS;
}

export function dropAnswer(terminalId: string): void {
  lastAt.delete(terminalId);
}
