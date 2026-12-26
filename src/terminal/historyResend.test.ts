import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getTranslation, LOCALE_LABELS, type Locale } from '../i18n';
import { resendPrompt } from './historyResend';
import { queueAutoInput, resetInputGate, setInputGateHost, setInputGateSubmitKeyResolver, writeHumanInput } from './inputGate';
import type { AgentTabState } from './programStatus';

let written = '';
let state: AgentTabState = 'idle';
const write = (data: string) => { written += data; };
/** The Enter comes more than a second after the text. */
const send = async (ms = 5_000) => {
  let result: unknown = 'still waiting';
  void resendPrompt('t1', 'again', () => state !== 'blocked').then((r) => { result = r; });
  await vi.advanceTimersByTimeAsync(ms);
  return result;
};

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  written = ''; state = 'idle';
  setInputGateHost({ getWriter: () => write, getAgentState: () => state, isAgentRunning: () => true });
  setInputGateSubmitKeyResolver(() => ({ key: '\r', needsReport: true }));
});
afterEach(() => { resetInputGate(); vi.useRealTimers(); });

it('is refused at once behind a draft, and goes out when the draft is deleted', async () => {
  writeHumanInput('t1', 'ab', write);
  expect([await send(50), written]).toEqual(['textInBox', 'ab']);
  writeHumanInput('t1', '\x7f', write);
  writeHumanInput('t1', '\x7f', write);
  expect([await send(), written]).toEqual([null, 'ab\x7f\x7fagain\r']);
});

it('does not speak of text in the box when other input that waited goes first', async () => {
  writeHumanInput('t1', 'a', write);
  void queueAutoInput('t1', 'note', { source: 'agent', origin: 'own', waitForBox: true });
  await vi.advanceTimersByTimeAsync(5_000);
  writeHumanInput('t1', '\x7f', write);
  expect([await send(50), written]).toEqual(['notNow', 'a\x7f']);
});

it('goes out when only the mark is set, as after an Esc', async () => {
  writeHumanInput('t1', '\x1b', write);
  expect([await send(), written]).toEqual([null, '\x1bagain\r']);
});

it('never answers a dialog, and is not called refused when its Enter is only owed', async () => {
  state = 'blocked';
  expect([await send(), written]).toEqual(['notNow', '']);
  state = 'idle';
  const result = send();
  await vi.advanceTimersByTimeAsync(10);
  state = 'blocked';
  expect([await result, written]).toEqual([null, 'again']);
});

it('has a text for each case in every language', () => {
  for (const key of ['title', 'textInBox', 'notNow'] as const) {
    const texts = (Object.keys(LOCALE_LABELS) as Locale[]).map((locale) => getTranslation(locale, `terminal.historyResend.${key}`));
    expect([new Set(texts).size, texts.some((text) => text.includes('historyResend'))]).toEqual([8, false]);
  }
});
