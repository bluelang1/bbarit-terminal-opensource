import { afterEach, describe, expect, it } from 'vitest';
import { Terminal } from 'xterm';
import { cursorLineText, rememberCursorLine } from './bufferLine';
import { dropLastCommand, feedTerminalInput, pendingInputOf, setLastCommandHost, setLastCommandMode } from './lastCommand';
import { createLibraryCapture, visibleCommand, type CaptureScreen } from './libraryCapture';

const T = 'lib';
afterEach(() => { dropLastCommand(T); setLastCommandHost(null); });

/**
 * A tab with a fake screen row. `type` goes the way of sendToPty (library, then the last-command
 * tracker, then the PTY echo); `other` is writeHumanToPty (menu paste, native paste event), which
 * the library never sees.
 */
function tab(opts: { row?: string; agent?: boolean; alt?: boolean } = {}) {
  const lib = createLibraryCapture();
  const st = { row: opts.row ?? '~ % ', agent: !!opts.agent, alternateBuffer: !!opts.alt, echo: true };
  const saved: string[] = [];
  const later: string[] = [];
  setLastCommandMode(T, st.agent ? 'agent' : 'shell');
  setLastCommandHost({ cursorLineText: () => st.row, isAlternateBuffer: () => st.alternateBuffer });
  const screen = (): CaptureScreen => ({
    agent: st.agent, alternateBuffer: st.alternateBuffer, row: st.row, pending: pendingInputOf(T),
  });
  const echo = (data: string) => { if (st.echo && data >= ' ') st.row += data.split(/[\r\n]/)[0]; };
  const send = (data: string) => {
    const got = lib.feed(data, screen);
    if (got?.cmd) saved.push(got.cmd);
    if (got?.checkLater) later.push(got.checkLater);
    feedTerminalInput(T, data);
    echo(data);
  };
  return {
    st, saved, later, lib, send,
    type: (text: string) => { for (const ch of Array.from(text)) send(ch); },
    other: (data: string) => { feedTerminalInput(T, data); echo(data); },
  };
}

describe('prompt library capture: what must not be kept', () => {
  it.each(['Password:', '[sudo] password for me: ', "Enter passphrase for key '/k': ", 'Token: ', '암호: '])(
    'drops text typed at a no-echo prompt (%s)', (row) => {
      const t = tab({ row });
      t.st.echo = false;
      t.type('test-secret');
      t.send('\r');
      expect(t.saved).toEqual([]);
      expect(t.later).toEqual([]);
    });

  it('drops a pasted secret at a no-echo prompt, with or without a trailing newline', () => {
    const t = tab({ row: 'Token: ' });
    t.st.echo = false;
    t.send('\x1b[200~'); t.send('tok-of-t1'); t.send('\x1b[201~'); t.send('\r');
    expect(t.saved).toEqual([]);
    t.send('tok-of-t1\r');
    expect(t.saved).toEqual([]);
    expect(t.later).toEqual(['tok-of-t1']);
    expect(visibleCommand('tok-of-t1', 'Token: ')).toBe('');
  });

  it('drops IME text committed at a no-echo prompt', () => {
    const t = tab({ row: 'Token: ' });
    t.st.echo = false;
    t.send('비밀'); t.send('글자'); t.send('\r');
    expect(t.saved).toEqual([]);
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

  it('drops a password typed in an agent tab when its row is a password prompt', () => {
    const t = tab({ row: 'Password:', agent: true });
    t.st.echo = false;
    t.type('test'); t.send('\r');
    t.send('test\r');
    expect(t.saved).toEqual([]);
    expect(t.later).toEqual([]);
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

  it('does not take a row the user did not type on an empty Enter', () => {
    const t = tab({ row: '100% done, press Enter to continue' });
    t.send('\r');
    const a = tab({ row: '❯ 1. Yes', agent: true });
    a.send('\r');
    a.send('\x1b[B'); a.st.row = '❯ 2. No'; a.send('\r');
    expect([...t.saved, ...a.saved]).toEqual([]);
  });

  it('saves nothing when the screen cannot be read', () => {
    const lib = createLibraryCapture();
    const blind = (): CaptureScreen => ({ agent: false, alternateBuffer: false, row: null, pending: { text: '', unknown: false } });
    lib.feed('npm test', blind);
    expect(lib.feed('\r', blind)).toEqual({ cmd: '' });
    expect(lib.feed('\r', () => ({ ...blind(), pending: { text: '', unknown: true } }))).toEqual({ cmd: '' });
  });
});

describe('prompt library capture: what is still kept', () => {
  it('ordinary shell commands, typed, pasted or committed by the IME', () => {
    const t = tab();
    t.type('npm tesx'); t.send('\x7f'); t.st.row = '~ % npm tes'; t.type('t'); t.send('\r');
    t.st.row = '~ % ';
    t.send('\x1b[200~'); t.send('git status'); t.send('\x1b[201~'); t.send('\r');
    t.st.row = '~ % ';
    t.send('echo '); t.send('안'); t.send('녕'); t.send('\r');
    expect(t.saved).toEqual(['npm test', 'git status', 'echo 안녕']);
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

  it('a command whose last keys are not on screen yet', () => {
    const t = tab();
    t.type('npm run dev');
    t.st.row = '~ % npm run d';
    t.send('\r');
    expect(t.saved).toEqual(['npm run dev']);
  });

  it('a command pasted together with its newline, once its echo is on screen', () => {
    const t = tab();
    t.send('ls -la\r');
    expect(t.saved).toEqual([]);
    expect(t.later).toEqual(['ls -la']);
    expect(visibleCommand('ls -la', '~ % ls -la')).toBe('ls -la');
  });

  it('a recalled or completed command, and one pasted from the menu', () => {
    const t = tab();
    t.send('\x1b[A'); t.st.row = '~ % git log'; t.send('\r');
    t.st.row = '~ % ';
    t.other('make all'); t.send('\r');
    expect(t.saved).toEqual(['git log', 'make all']);
    t.st.row = 'Token: ';
    t.st.echo = false;
    t.other('tok-of-t1'); t.send('\r');
    expect(t.saved).toEqual(['git log', 'make all']);
  });

  it('prompts typed in agent tabs, wherever the agent draws them', () => {
    const t = tab({ row: '? for shortcuts', agent: true, alt: true });
    t.st.echo = false;
    t.type('fix the login page'); t.send('\r');
    t.st.row = '│ then tell me the password:';
    t.type('open the page and then tell me the password:'); t.send('\r');
    t.st.row = '';
    t.send('first line\rsecond line');
    expect(t.saved).toEqual(['fix the login page', 'open the page and then tell me the password:', 'first line']);
  });
});

describe('rememberCursorLine', () => {
  const write = (term: Terminal, data: string) => new Promise<void>((done) => { term.write(data, done); });

  it('reads the line the text was pasted on after the cursor moved on, wrapped rows included', async () => {
    const term = new Terminal({ cols: 20, rows: 4, allowProposedApi: true });
    await write(term, 'x\r\n~ % ');
    const read = rememberCursorLine(term);
    await write(term, 'echo one two three four five\r\nout\r\n~ % ');
    expect(cursorLineText(term)?.trim()).toBe('~ %');
    expect(read()).toBe('~ % echo one two three four five');
    term.dispose();
  });

  it('gives the bare prompt when nothing was echoed, and null when the line is gone', async () => {
    const term = new Terminal({ cols: 40, rows: 3, scrollback: 0, allowProposedApi: true });
    await write(term, 'Token: ');
    const read = rememberCursorLine(term);
    await write(term, '\r\nok');
    expect(read()?.trim()).toBe('Token:');
    const gone = rememberCursorLine(term);
    await write(term, '\r\n1\r\n2\r\n3\r\n4');
    expect(gone()).toBeNull();
    term.dispose();
  });
});
