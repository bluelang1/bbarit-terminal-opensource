import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Terminal } from 'xterm';
import { cursorLineText, ECHO_CHECKS_MS, screenText, whenEchoed } from './bufferLine';
import { dropLastCommand, feedTerminalInput, lastCommandOf, noteAgentStatus, pendingInputOf, setLastCommandHost, setLastCommandMode } from './lastCommand';
import { createLibraryCapture, type CapturedLine, type CaptureScreen } from './libraryCapture';
import { enqueueRemoteCommand, setTerminalStatesGetter } from './remoteMirror';
import type { TerminalState } from './terminalStates';

const T = 'lib';
afterEach(() => { dropLastCommand(T); setLastCommandHost(null); setTerminalStatesGetter(() => new Map()); vi.useRealTimers(); });

/**
 * A tab with a fake screen: `above` is what is over the cursor row. `send` goes the way of
 * sendToPty (library, then the last-command tracker, then the PTY echo); `other` is writeHumanToPty
 * (menu paste, native paste event), which the library never sees.
 */
function tab(opts: { row?: string; above?: string; agent?: boolean; alt?: boolean } = {}) {
  const lib = createLibraryCapture();
  const st = { row: opts.row ?? '~ % ', above: opts.above ?? '', agent: !!opts.agent, alternateBuffer: !!opts.alt, echo: true };
  const saved: string[] = [];
  const mirrored: string[] = [];
  const waiting: CapturedLine[] = [];
  const screen = () => `${st.above}\n${st.row}`;
  setLastCommandMode(T, st.agent ? 'agent' : 'shell');
  setLastCommandHost({ cursorLineText: () => st.row, isAlternateBuffer: () => st.alternateBuffer, screenText: screen });
  const keep = (line: CapturedLine, cmd: string) => {
    if (!cmd) return;
    saved.push(cmd);
    if (!line.untyped) mirrored.push(cmd);
  };
  const echo = (data: string) => { if (st.echo && data >= ' ') st.row += data.split(/[\r\n]/)[0]; };
  const send = (data: string) => {
    const got = lib.feed(data, (): CaptureScreen => ({
      agent: st.agent, alternateBuffer: st.alternateBuffer, row: st.row, screen: screen(), pending: pendingInputOf(T),
    }));
    if (got) keep(got, got.cmd);
    if (got?.recheck) waiting.push(got);
    feedTerminalInput(T, data);
    echo(data);
  };
  return {
    st, saved, mirrored, send,
    type: (text: string) => { for (const ch of Array.from(text)) send(ch); },
    other: (data: string) => { feedTerminalInput(T, data); echo(data); },
    /** Time passes: lines whose text was not on screen at Enter are looked at again. */
    settle: (line = st.row) => { for (const w of waiting.splice(0)) keep(w, w.recheck!({ line, screen: screen() })); },
  };
}

describe('captured line: what must not be kept or sent', () => {
  it.each(['Password:', '[sudo] password for me: ', "Enter passphrase for key '/k': ", 'Token: ', '암호: '])(
    'drops text typed or pasted at a no-echo prompt (%s)', (row) => {
      for (const agent of [false, true]) {
        const t = tab({ row, agent, above: '~ % deploy --prod' });
        t.st.echo = false;
        t.type('test-secret'); t.send('\r'); t.settle();
        t.send('\x1b[200~'); t.send('tok-of-t1'); t.send('\x1b[201~'); t.send('\r'); t.settle();
        t.send('tok-of-t1\r'); t.settle();
        t.send('비밀'); t.send('글자'); t.send('\r'); t.settle();
        t.other('tok-of-t1'); t.send('\r'); t.settle();
        expect(t.saved).toEqual([]);
        expect(t.mirrored).toEqual([]);
      }
    });

  it('drops a secret at a no-echo prompt after ↑, Tab or cursor keys too', () => {
    for (const row of ['Token: ', 'Token > ']) {
      for (const key of ['\x1b[A', '\t', '\x1b[D']) {
        const t = tab({ row });
        t.st.echo = false;
        t.type('tok-of-t1'); t.send(key); t.send('\r'); t.settle();
        expect(t.saved).toEqual([]);
      }
    }
  });

  it('drops a password that also appears in its own prompt, or that the prompt echoes', () => {
    const t = tab({ row: '[sudo] password for me: ' });
    t.st.echo = false;
    t.type('sudo'); t.send('\r');
    t.st.row = 'Enter token: ';
    t.type('token'); t.send('\r');
    t.st.row = 'Password: ';
    t.st.echo = true;
    t.type('test'); t.send('\r');
    expect(t.saved).toEqual([]);
  });

  it('drops keys typed in a full-screen program of a shell tab, and does not mix them into the next command', () => {
    const t = tab({ row: '5 > hello', alt: true });
    t.type('ihello :wq'); t.send('\r');
    t.send('\r');
    t.type('q');
    t.st.alternateBuffer = false;
    t.st.row = '~ % ';
    t.type('npm test'); t.send('\r');
    expect(t.saved).toEqual(['npm test']);
  });

  it('does not take a row the user did not type: a plain Enter, a menu choice, a password question', () => {
    const t = tab({ row: '100% done, press Enter to continue' });
    t.send('\r');
    const a = tab({ row: '❯ 1. Yes', agent: true });
    a.send('\r');
    a.send('\x1b[B'); a.st.row = '❯ 2. No'; a.send('\r');
    a.send('\x1b[A'); a.st.row = '> Password:'; a.send('\r');
    expect([...t.saved, ...a.saved]).toEqual([]);
  });

  it('keeps nothing when the screen cannot be read', () => {
    const lib = createLibraryCapture();
    const blind = (): CaptureScreen => ({ agent: false, alternateBuffer: false, row: null, screen: null, pending: { text: '', unknown: false } });
    lib.feed('npm test', blind);
    expect(lib.feed('\r', blind)?.cmd).toBe('');
    lib.feed('\x1b[A', blind);
    expect(lib.feed('\r', blind)?.cmd).toBe('');
  });
});

describe('captured line: what is still kept', () => {
  it('ordinary shell commands, typed, pasted or committed by the IME', () => {
    const t = tab();
    t.type('npm tesx'); t.send('\x7f'); t.st.row = '~ % npm tes'; t.type('t'); t.send('\r');
    t.st.row = '~ % ';
    t.send('\x1b[200~'); t.send('git status'); t.send('\x1b[201~'); t.send('\r');
    t.st.row = '~ % ';
    t.send('echo '); t.send('안'); t.send('녕'); t.send('\r');
    expect(t.saved).toEqual(['npm test', 'git status', 'echo 안녕']);
    expect(t.mirrored).toEqual(t.saved);
  });

  it('commands that mention a password, or run in a folder or on a host named like one', () => {
    for (const [row, cmd] of [
      ['~ % ', 'cat password.txt'], ['~ % ', 'echo 암호'], ['~ % ', 'echo "new password:"'],
      ['~/password-app % ', 'npm test'], ['me@host:~/password$ ', 'ls -la'],
    ]) {
      const t = tab({ row });
      t.type(cmd); t.send('\r');
      expect(t.saved).toEqual([cmd]);
    }
  });

  it('a command whose last keys are not on screen yet, or that was pasted with its newline', () => {
    const t = tab();
    t.type('npm run dev');
    t.st.row = '~ % npm run d';
    t.send('\r');
    expect(t.saved).toEqual(['npm run dev']);
    t.st.row = '~ % ';
    t.send('ls -la\r');
    expect(t.saved).toHaveLength(1);
    t.settle('~ % ls -la');
    expect(t.saved).toEqual(['npm run dev', 'ls -la']);
  });

  it('a shell line edited with the arrows or Ctrl+W, as it stands on the row', () => {
    const t = tab({ row: '➜ ' });
    t.type('git stats'); t.send('\x1b[D'); t.type('u'); t.st.row = '➜ git status'; t.send('\r');
    t.st.row = '➜ ';
    t.type('npm run tset'); t.send('\x17'); t.st.row = '➜ npm run '; t.type('test'); t.send('\r');
    expect(t.saved).toEqual(['git status', 'npm run test']);
  });

  it('a recalled or completed command, whole, and one pasted from the menu; none of them goes to a chat', () => {
    const t = tab();
    t.send('\x1b[A'); t.st.row = '~ % git log'; t.send('\r');
    t.st.row = '~ % ';
    t.other('make all'); t.send('\r');
    expect(t.saved).toEqual(['git log', 'make all']);
    expect(t.mirrored).toEqual([]);
    t.st.row = '~ % ';
    t.type('cd Doc'); t.send('\t'); t.st.row = '~ % cd Documents/'; t.send('\r');
    expect(t.saved[2]).toBe('cd Documents/');
  });

  it('prompts recalled with ↑ in an agent tab', () => {
    const t = tab({ row: '❯ ', agent: true });
    t.send('\x1b[A'); t.st.row = '❯ fix the login page'; t.send('\r');
    t.st.row = '❯ ';
    t.send('\x12'); t.st.row = '❯ write the tests'; t.send('\r');
    expect(t.saved).toEqual(['fix the login page', 'write the tests']);
    expect(t.mirrored).toEqual([]);
  });

  it('prompts typed in agent tabs, wherever and whenever the agent draws them', () => {
    const t = tab({ row: '? for shortcuts', agent: true, alt: true });
    t.st.echo = false;
    // Wrapped in a box, the cursor parked elsewhere.
    t.st.above = '│ ❯ open the settings page and │\n│   then tell me what it says  │';
    t.type('open the settings page and then tell me what it says'); t.send('\r');
    // The end of the user's own sentence looks like a question.
    t.st.above = '❯ look at the form and';
    t.st.row = '  then tell me the password:';
    t.type('look at the form and then tell me the password:'); t.send('\r');
    expect(t.saved).toHaveLength(2);
    // A busy agent draws it after Enter.
    t.st.above = 'Working…'; t.st.row = '';
    t.type('also run lint'); t.send('\r');
    expect(t.saved).toHaveLength(2);
    t.st.above = '> also run lint';
    t.settle();
    // Pastes the agent shows only as a placeholder.
    t.send(`${'long text '.repeat(40)}`); t.send('\r');
    t.send('first line\rsecond line');
    t.st.above = '❯ [Pasted text #1 +1 lines]';
    t.settle();
    expect(t.saved.slice(2)).toEqual(['also run lint', 'long text '.repeat(40).trim(), 'first line']);
    expect(t.mirrored).toEqual(t.saved);
  });
});

describe('last command in an agent tab whose agent has quit to the shell', () => {
  it.each(['Password:', 'Token: '])('does not record what is typed at a no-echo prompt (%s)', (row) => {
    for (const reported of [true, false]) {
      dropLastCommand(T);
      const t = tab({ row: '~ % ', agent: true });
      if (reported) { noteAgentStatus(T, 'idle'); noteAgentStatus(T, 'idle', { cleared: true }); }
      t.type('sudo ls'); t.send('\r');
      expect(lastCommandOf(T)).toBe('sudo ls');
      t.st.row = row;
      t.st.echo = false;
      t.type('test-secret'); t.send('\r');
      expect(lastCommandOf(T)).toBe('sudo ls');
    }
  });

  it('still commits on the working report without looking at the screen', () => {
    const t = tab({ row: '', agent: true });
    t.st.echo = false;
    noteAgentStatus(T, 'idle');
    t.type('hello there'); t.send('\r');
    noteAgentStatus(T, 'working');
    expect(lastCommandOf(T)).toBe('hello there');
  });
});

describe('chat mirrors', () => {
  it('enqueueRemoteCommand sends one command, redacted, only when mirroring is on', () => {
    const sent: string[] = [];
    const link = { enabled: true, mirrorCommands: true, mirrorOutput: false, label: 'web', channelId: 'c1' };
    setTerminalStatesGetter(() => new Map([[T, { slack: link } as unknown as TerminalState]]));
    const config = { maxChunkSize: 3900, stateKey: 'slack' as const, sendFn: (text: string) => { sent.push(text); } };
    enqueueRemoteCommand(T, 'export DISCORD_BOT_TOKEN=tok-of-t1', config);
    enqueueRemoteCommand(T, '  ', config);
    link.mirrorCommands = false;
    enqueueRemoteCommand(T, 'ls', config);
    expect(sent).toEqual(['[web] $ export DISCORD_BOT_TOKEN=***']);
  });

  it('XTerminal sends no raw keystrokes: only accepted lines and handled `:` commands', () => {
    const source = readFileSync('src/XTerminal.tsx', 'utf8');
    expect(source).not.toMatch(/FromKeystrokes|maybeMirrorCommandToTelegram/);
    expect(source.match(/^.*mirrorCommandToChats\(.*$/gm)?.map((l) => l.trim())).toEqual([
      'if (line && !line.untyped) whenLineShown(terminalId, line, (cmd) => mirrorCommandToChats(terminalId, cmd));',
      'if (!line.untyped) mirrorCommandToChats(terminalId, cmd);',
      'if (handled) { mirrorCommandToChats(terminalId, v); return; } // the app\'s own `:` command',
      'if (handled) { mirrorCommandToChats(terminalId, value); return; }',
    ]);
  });
});

describe('whenEchoed (real xterm buffer)', () => {
  const write = (term: Terminal, data: string) => new Promise<void>((done) => { term.write(data, done); });
  const LAST = ECHO_CHECKS_MS[ECHO_CHECKS_MS.length - 1];
  const wait = (ms: number) => new Promise((done) => { setTimeout(done, ms); });

  it('reads the line the text was pasted on after the cursor moved on, wrapped rows included', async () => {
    const term = new Terminal({ cols: 20, rows: 4, allowProposedApi: true });
    await write(term, 'x\r\n~ % ');
    const seen: Array<string | null> = [];
    const kept: string[] = [];
    whenEchoed(term, ({ line }) => { seen.push(line); return line?.includes('five') ? 'ok' : ''; }, (text) => kept.push(text));
    await write(term, 'echo one two three four five\r\nout\r\n~ % ');
    expect(cursorLineText(term)?.trim()).toBe('~ %');
    expect(screenText(term)?.split('\n')).toHaveLength(4);
    await wait(ECHO_CHECKS_MS[0] + 100);
    expect(seen).toEqual(['~ % echo one two three four five']);
    expect(kept).toEqual(['ok']);
    term.dispose();
  });

  it('never keeps text that does not show up, and gives null once the line is gone', async () => {
    const term = new Terminal({ cols: 40, rows: 3, scrollback: 0, allowProposedApi: true });
    await write(term, 'Token: ');
    const seen: Array<string | undefined> = [];
    const kept: string[] = [];
    whenEchoed(term, ({ line }) => { seen.push(line?.trim()); return ''; }, (text) => kept.push(text));
    await wait(ECHO_CHECKS_MS[0] + 100);
    await write(term, '\r\n1\r\n2\r\n3\r\n4');
    await wait(LAST - ECHO_CHECKS_MS[0]);
    expect(seen).toEqual(['Token:', undefined, undefined]);
    expect(kept).toEqual([]);
    term.dispose();
  }, 10000);
});
