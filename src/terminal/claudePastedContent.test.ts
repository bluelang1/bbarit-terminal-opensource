// Claude Code reports a long paste inside a wrapper. What the app types is known in it too: by the
// history (claudePromptReport.ts) and by the bundled prompt hook.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../hooks/useKV', () => ({
  kvGet: async () => null, kvSet: async () => {}, kvDelete: async () => {}, kvKeyDegraded: () => false,
}));

import { recordReportedPrompt } from './claudePromptReport';
import { queueAutoInput, resetInputGate, setInputGateClock, setInputGateHost } from './inputGate';
import { dropRequestHistory, requestHistoryOf } from './requestHistory';

const T = 'term-1';
const wrapped = (text: string, id = '0075', end = id) => `<pasted_content id="${id}">\n${text}\n</pasted_content id="${end}">\n`;
const NOTE = '<bbarit from="t1">\nproceed as the lead agent\n</bbarit>';

describe('the history', () => {
  const report = (prompt: string, truncated = false) => recordReportedPrompt({ terminalId: T, prompt, truncated }, () => true);
  const rows = () => requestHistoryOf(T).map((r) => r.automatic === true);
  const typed = async (text: string) => {
    setInputGateHost({ getWriter: () => () => {} });
    setInputGateClock({ sleep: async () => {} });
    await queueAutoInput(T, text, { source: 'scheduler', origin: 'own' });
  };
  afterEach(() => { resetInputGate(); dropRequestHistory(T); });

  it('has no row for a long note between tabs', () => {
    report(NOTE);
    report(wrapped(NOTE));
    report(`<pasted_content id="0075">\n${NOTE}`, true);
    expect(rows()).toEqual([]);
  });

  it('has one when there is more than the note, or the wrapper is not one', () => {
    const others = [`${wrapped(NOTE)}mine`, wrapped(NOTE) + wrapped(NOTE), wrapped(NOTE, '0075', '0076'), wrapped(`see ${NOTE}`), `<pasted_content id="0075">\n${NOTE}`];
    others.forEach((text) => report(text));
    expect(rows()).toEqual(others.map(() => false));
  });

  it('says that the app typed a long text, once, and only when it is exactly that', async () => {
    await typed('first line\nsecond line');
    report(wrapped('first line\nsecond line, and mine'));
    report(`${wrapped('first line\nsecond line')}mine`);
    report(wrapped('first line\nsecond line'));
    report(wrapped('first line\nsecond line'));
    expect(rows()).toEqual([false, true, false, false]);
    await typed('a very long text');
    report('<pasted_content id="0075">\na very long', true);
    expect(rows()[0]).toBe(true);
  });
});

describe.skipIf(process.platform === 'win32')('the prompt hook', () => {
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'bbarit-pasted-hook-'));
    writeFileSync(path.join(dir, 'curl'), "#!/bin/sh\nprintf '%s' 'proceed as the lead agent'\n");
    chmodSync(path.join(dir, 'curl'), 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const isLead = (prompt: string) => {
    const res = spawnSync('/bin/sh', [path.resolve(__dirname, '../../src-tauri/resources/claude-hooks/user-prompt-submit.sh')], {
      input: JSON.stringify({ prompt }), encoding: 'utf8', env: { PATH: `${dir}:${process.env.PATH ?? '/usr/bin:/bin'}`, BBARIT_BRIDGE_PORT: '1' },
    });
    expect([res.status, res.stderr]).toEqual([0, '']);
    return res.stdout !== '';
  };

  it('takes a long note between tabs for one, and the words of the user behind it for theirs', () => {
    expect([NOTE, wrapped(NOTE)].map(isLead)).toEqual([false, false]);
    expect([`${wrapped(NOTE)}\nproceed as the lead agent`, wrapped(`see this: ${NOTE}`)].map(isLead)).toEqual([true, true]);
  });
});
