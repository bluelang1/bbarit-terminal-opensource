import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import type { Terminal } from 'xterm';
import { flushRemoteScreen, mirrorScreenText,setTerminalStatesGetter, type RemotePlatformConfig } from './remoteMirror';
import type { TerminalState } from './terminalStates';

const screen = (rows: string[]) => ({
  rows: rows.length,
  buffer: { active: { baseY: 0, getLine: (i: number) => ({ translateToString: () => rows[i] ?? '' }) } },
}) as unknown as Terminal;

function flush(stateKey: RemotePlatformConfig['stateKey'], rows: string[], maxChunkSize = 3900, st: Partial<TerminalState> = {}) {
  const sent: Array<{ text: string; to?: string }> = [];
  const state = Object.assign(st, { term: screen(rows), [stateKey]: { enabled: true, mirrorCommands: true, mirrorOutput: true, chatId: '11' } }) as TerminalState;
  setTerminalStatesGetter(() => new Map([['t1', state]]));
  flushRemoteScreen('t1', { stateKey, maxChunkSize, sendFn: (text, to) => { sent.push({ text, to }); } });
  return { sent, state };
}

afterEach(() => setTerminalStatesGetter(() => new Map()));

describe('mirrorScreenText (what XTerminal sends to Telegram)', () => {
  it('hides every known name, Discord tokens included', () => {
    expect(mirrorScreenText('(thinking)\nDISCORD_BOT_TOKEN=tok-of-t1\n\n\n\nDISCORD_TOKEN = "test"\nPORT=1\n\n'))
      .toBe('DISCORD_BOT_TOKEN=***\n\nDISCORD_TOKEN = ***\nPORT=1');
  });

  it('hides a secret before cutting, so the cut cannot leave a bare value behind', () => {
    // The last 20 characters start inside `tok-of-t1`; cutting first would drop the name and send the value.
    const screen = `TELEGRAM_BOT_TOKEN=tok-of-t1\n${'x'.repeat(14)}`;
    expect(screen.slice(-20)).toContain('of-t1');
    const out = mirrorScreenText(screen, 20);
    expect(out).toHaveLength(20);
    expect(out).toBe(`N=***\n${'x'.repeat(14)}`);
  });

  it('XTerminal has no copy of its own', () => {
    const source = readFileSync('src/XTerminal.tsx', 'utf8');
    expect(source).toContain('const trimmed = mirrorScreenText(readTerminalScreen(st.term), TELEGRAM_SCREEN_SNAPSHOT_MAX_CHARS);');
    expect(source).not.toMatch(/OPENAI_API_KEY|redactTelegramSecrets/);
  });
});

describe('flushRemoteScreen hides secrets in the mirrored screen', () => {
  it.each(['telegram', 'discord', 'slack'] as const)('%s', (stateKey) => {
    const { sent } = flush(stateKey, ['$ cat .env', 'TELEGRAM_BOT_TOKEN=tok-of-t1', 'OPENAI_API_KEY="test"', 'PORT=3000']);
    expect(sent).toEqual([{ text: '$ cat .env\nTELEGRAM_BOT_TOKEN=***\nOPENAI_API_KEY=***\nPORT=3000', to: '11' }]);
  });

  it('hides them in both halves of a screen that is too long for one message', () => {
    const { sent } = flush('telegram', ['TELEGRAM_BOT_TOKEN=tok-of-t1', 'x'.repeat(80), 'DISCORD_BOT_TOKEN=tok-of-t2'], 60);
    expect(sent.length).toBe(2);
    expect(sent.map((m) => m.text).join('\n')).not.toContain('tok-of');
  });

  it('hides them in a message that carries only the changed lines', () => {
    const before = ['a', 'b', 'c', 'd', 'e', 'f', '$ '];
    const { state } = flush('telegram', before);
    const { sent } = flush('telegram', [...before.slice(0, 6), '$ echo TELEGRAM_TOKEN=tok-of-t1'], 3900, state);
    expect(sent.map((m) => m.text)).toEqual(['$ echo TELEGRAM_TOKEN=***']);
  });
});
