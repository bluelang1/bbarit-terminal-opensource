// Forced text of the app that lands behind a draft of the host: the draft is still the host's.
import { beforeEach, expect, it } from 'vitest';
import { automaticTextComes, automaticTextStays, confirmInputBoxEmpty, feedInputBox, knownTextOf, resetInputBoxes } from './inputBox';

const T = 'term-1';
beforeEach(() => { localStorage.clear(); resetInputBoxes(); confirmInputBoxEmpty(T); });

const force = (text: string) => { automaticTextComes(T, text); automaticTextStays(T); };

it.each([['plain text', 'run it'], ['a line break', '\n'], ['a space', ' '],['text with a tab', 'a\tb'], ['text with an escape sequence', '\x1b[31mred\x1b[0m']])(
  '%s behind a known draft does not make the box the app’s', (_what, text) => {
    feedInputBox(T, 'draft', { needsReport: true });
    force(text);
    expect(knownTextOf(T)).toBe('mixed');
  },
);

it('in an empty box it is the app’s, also with a control character', () => {
  force('a\tb');
  expect(knownTextOf(T)).toBe('app');
});

it('a mere key of the app behind a draft leaves it unknown what is there', () => {
  feedInputBox(T, 'draft', { needsReport: true });
  automaticTextComes(T, '\x1b');
  automaticTextStays(T, false);
  expect(knownTextOf(T)).toBeNull();
});
