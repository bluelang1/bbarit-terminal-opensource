import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Terminal } from 'xterm';
import { resetInputGate, writeHumanInput } from './inputGate';
import { dropLastCommand, lastCommandOf, noteAgentStatus, setLastCommandHost, setLastCommandMode, subscribeCommittedCommands } from './lastCommand';
import { createLineCapture } from './libraryCapture';
import { ECHO_CHECKS_MS } from './lineWatch';
import { enqueueRemoteCommand, setTerminalStatesGetter } from './remoteMirror';
import type { TerminalState } from './terminalStates';

const T = 'lib';
const ALL = ECHO_CHECKS_MS[ECHO_CHECKS_MS.length - 1] + 100;
const terms: Terminal[] = [];

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  dropLastCommand(T);
  setLastCommandHost(null);
  resetInputGate();
  setTerminalStatesGetter(() => new Map());
  for (const t of terms.splice(0)) t.dispose();
  vi.useRealTimers();
});

/**
 * A tab with a real xterm buffer and the app's own input path (writeHumanInput → last command and
 * line capture → sinks). Only the program behind the PTY is played: `out` prints, `keys` types with
 * echo, `hidden` without.
 */
function tab(prompt = '~ % ', opts: { agent?: boolean; cols?: number; rows?: number; scrollback?: number } = {}) {
  const term = new Terminal({ cols: opts.cols ?? 80, rows: opts.rows ?? 12, scrollback: opts.scrollback ?? 100, allowProposedApi: true });
  terms.push(term);
  const core = (term as unknown as { _core: { writeSync: (d: string) => void } })._core;
  const out = (data: string) => core.writeSync(data);
  const state = { exited: false };
  setLastCommandMode(T, opts.agent ? 'agent' : 'shell');
  setLastCommandHost({ term: () => term, agentExited: () => state.exited });
  const seen = { library: [] as string[], toast: [] as string[], title: [] as string[], mirror: [] as string[] };
  const sinks = {
    library: (c: string) => { seen.library.push(c); },
    toast: (c: string) => { seen.toast.push(c); },
    title: (c: string) => { seen.title.push(c); },
    mirror: (c: string) => { seen.mirror.push(c); },
  };
  const capture = createLineCapture();
  /** One write through sendToPty. */
  const send = (data: string) => writeHumanInput(T, data, () => {}, (line) => capture.feed(T, data, line, sinks));
  out(prompt);
  return {
    term, out, send, seen, state,
    keys: (text: string) => { for (const ch of Array.from(text)) { send(ch); out(ch); } },
    hidden: (text: string) => { for (const ch of Array.from(text)) send(ch); },
    /** The input bar: the whole line and Enter in one write; only the chat mirror listens. */
    bar: (value: string) => writeHumanInput(T, `${value}\r`, () => {}, (line) => createLineCapture()
      .feed(T, `${value}\r`, line, { mirror: sinks.mirror })),
    /** Menu paste and the native paste event: nothing but the last command sees it. */
    menuPaste: (text: string) => writeHumanInput(T, text, () => {}),
    wait: (ms = ALL) => { vi.advanceTimersByTime(ms); },
    all: () => [...seen.library, ...seen.toast, ...seen.title, ...seen.mirror, lastCommandOf(T)].filter(Boolean),
  };
}

/** Every way to enter `secret` at a no-echo prompt must leave every sink empty. */
const WAYS: Array<[string, (t: ReturnType<typeof tab>, secret: string) => void]> = [
  ['typed', (t, s) => { t.hidden(s); t.send('\r'); }],
  ['pasted', (t, s) => { t.send('\x1b[200~'); t.send(s); t.send('\x1b[201~'); t.send('\r'); }],
  ['pasted with its newline', (t, s) => { t.send(`${s}\r`); }],
  ['input bar', (t, s) => { t.bar(s); }],
  ['menu paste', (t, s) => { t.menuPaste(s); t.send('\r'); }],
  ['IME commits', (t, s) => { t.send(s.slice(0, 2)); t.send(s.slice(2)); t.send('\r'); }],
  ['after ↑', (t, s) => { t.send('\x1b[A'); t.hidden(s); t.send('\r'); }],
  ['before Tab', (t, s) => { t.hidden(s); t.send('\t'); t.send('\r'); }],
  ['edited with ←', (t, s) => { t.hidden(s); t.send('\x1b[D'); t.send('\x1b[D'); t.send('\r'); }],
  ['after Home', (t, s) => { t.hidden(s); t.send('\x01'); t.send('\r'); }],
];

describe.each([['shell tab', false], ['agent tab without a report', true]])('secrets at a no-echo prompt: %s', (_name, agent) => {
  it.each([
    ['Password:', 'test'],
    ['[sudo] password for me: ', 'me'],
    ['[sudo] Passwort für admin: ', 'admin123'],
    ['[sudo] Mot de passe de marie : ', 'marie1'],
    ['[sudo] Mot de passe de marie : ', 'pass12'],
    ['[sudo] admin のパスワード: ', 'admin123'],
    ['Token: ', 'Tokyo1'],
    ['Token: ', 'Token'],
    ['Enter value for deploy', 'deploy'], // no known word, no separator, equal to the prompt's end
    ['unlock > ', 'unlock'],
    ['Code (main) ', 'main'],
    ['암호: ', '암호123'],
  ])('%s', (prompt, secret) => {
    for (const [, enter] of WAYS) {
      dropLastCommand(T);
      const t = tab(`~ % npm run test\r\n1,234 passed 1.123\r\n2026-11-02 hunter2\r\n${prompt}`, { agent });
      enter(t, secret);
      t.out('\r\nok\r\n~ % ');
      t.wait();
      expect(t.all()).toEqual([]);
    }
  });

  it.each([
    ['123456', '1,234 files, 1.123 s'], ['202611', '2026-11-02 done'], ['test1', 'npm run test1x'],
    ['hunter2-pr', 'hunter2'], ['deploy99', 'Starting deployment'], ['deploy', 'Starting deploy'],
    ['admin', 'Welcome admin'], ['main', 'on branch main, clean'],
  ])('%s, when "%s" is on screen before, while typing and after', (secret, noise) => {
    for (const [, enter] of WAYS) {
      dropLastCommand(T);
      const t = tab(`${noise}\r\nEnter it: `, { agent });
      t.send(secret[0]);
      t.out(`\r\n${noise}\r\nEnter it: `);
      t.send('\x03');
      enter(t, secret);
      t.out(`\r\n${noise}\r\n`);
      t.wait(ECHO_CHECKS_MS[0] + 1);
      t.out(`${noise}\r\n~ % `);
      t.wait();
      expect(t.all()).toEqual([]);
    }
  });

  it('a secret that stands in the right prompt', () => {
    const t = tab('', { agent });
    t.out('Code: \x1b[30Gadmin\x1b[7G');
    t.send('admin\r'); t.wait();
    t.hidden('admin'); t.send('\x01'); t.send('\r'); t.wait();
    expect(t.all()).toEqual([]);
  });

  it('a secret typed before its prompt is drawn', () => {
    const t = tab('', { agent });
    t.hidden('to');
    t.out('Enter token');
    t.hidden('ken');
    t.send('\r'); t.wait();
    expect(t.all()).toEqual([]);
  });

  it('a secret followed within 4 s by a similar command', () => {
    const t = tab('Enter it: ', { agent });
    t.hidden('deploy'); t.send('\r');
    t.out('\r\n~ % ');
    t.keys('deploy --prod'); t.send('\r'); t.out('\r\n~ % ');
    t.wait();
    expect(t.seen.library).toEqual(['deploy --prod']);
    expect(t.seen.mirror).toEqual(['deploy --prod']);
    expect(lastCommandOf(T)).toBe('deploy --prod');
  });

  it('a 220-character secret under an old paste label', () => {
    const t = tab('[Pasted text #1 +3 lines]\r\nEnter it: ', { agent });
    t.send('k'.repeat(220)); t.send('\r'); t.wait();
    t.send(`${'k'.repeat(220)}\rsecond`); t.wait();
    expect(t.all()).toEqual([]);
  });

  it('a password that a prompt shows, or shows as stars', () => {
    const t = tab('Passwort: ', { agent });
    t.keys('test'); t.send('\r'); t.wait();
    t.out('\r\nEnter it: ');
    for (const ch of 'secret') { t.send(ch); t.out('*'); }
    t.send('\r'); t.wait();
    expect(t.all()).toEqual([]);
  });

  it('nothing is kept without a terminal to look at', () => {
    const t = tab('~ % ', { agent });
    setLastCommandHost({ term: () => null });
    t.keys('test'); t.send('\r'); t.wait();
    expect(t.all()).toEqual([]);
  });
});

describe('secrets after the agent quit to the shell', () => {
  it.each([[true], [false]])('7501 clear reported: %s', (reported) => {
    const t = tab('› ', { agent: true });
    if (reported) { noteAgentStatus(T, 'idle'); noteAgentStatus(T, 'idle', { cleared: true }); t.state.exited = true; }
    t.out('\r\n~ % ');
    t.keys('sudo ls'); t.send('\r');
    expect(lastCommandOf(T)).toBe('sudo ls');
    t.out('\r\n[sudo] Passwort für admin: ');
    t.hidden('admin123'); t.send('\r'); t.out('\r\nadmin123x\r\n'); t.wait();
    expect(t.seen.library).toEqual(['sudo ls']);
    expect(t.seen.mirror).toEqual(['sudo ls']);
    expect(lastCommandOf(T)).toBe('sudo ls');
  });
});

describe('shell lines that are kept', () => {
  it.each(['npm test', 'cat password.txt', 'echo "new password:"', 'echo 안녕 | wc', 'ls', 'x'.repeat(200)])('%s', (cmd) => {
    const t = tab('~/token-app % ', { cols: 40 });
    t.keys(cmd); t.send('\r');
    expect(t.seen.mirror).toEqual([cmd]);
    expect(t.seen.toast).toEqual([cmd]);
    expect(t.seen.title).toEqual([cmd]);
    expect(t.seen.library).toEqual(cmd.length >= 3 ? [cmd] : []);
    expect(lastCommandOf(T)).toBe(cmd);
  });

  it('pasted, pasted with its newline, from the input bar, IME syllables', () => {
    const t = tab();
    t.send('\x1b[200~'); t.send('git status'); t.out('git status'); t.send('\x1b[201~'); t.send('\r');
    t.out('\r\n~ % ');
    t.send('ls -la\r'); t.out('ls -la\r\ntotal 0\r\n~ % '); t.wait();
    t.bar('make all'); t.out('make all\r\n~ % '); t.wait();
    for (const s of ['echo ', '안', '녕']) { t.send(s); t.out(s); }
    t.send('\r');
    expect(t.seen.library).toEqual(['git status', 'ls -la', 'echo 안녕']);
    expect(t.seen.mirror).toEqual(['git status', 'ls -la', 'make all', 'echo 안녕']);
    expect(lastCommandOf(T)).toBe('echo 안녕');
  });

  it('only the first line of a multi-line paste', () => {
    const t = tab();
    t.send('\x1b[200~'); t.send('echo a\recho b'); t.out('echo a\r\necho b'); t.send('\x1b[201~'); t.send('\r');
    t.wait();
    expect(t.seen.mirror).toEqual(['echo a']);
    expect(lastCommandOf(T)).toBe('echo a …');
  });

  it('slow echo: the rest of the line arrives after Enter', () => {
    const t = tab();
    t.hidden('git status'); t.out('git st'); t.send('\r');
    expect(t.all()).toEqual([]);
    t.out('atus\r\nclean\r\n~ % '); t.wait();
    t.hidden('gst'); t.out('gs'); t.send('\r'); t.out('t\r\n~ % '); t.wait();
    expect(t.seen.library).toEqual(['git status', 'gst']);
    expect(lastCommandOf(T)).toBe('gst');
  });

  it('a right prompt or suggestion that ends in ? or :', () => {
    const t = tab('~ % \x1b[30Gmain ?\x1b[5G');
    t.keys('npm test'); t.send('\r');
    t.out('\r\n~ % ');
    t.keys('git log'); t.out(' --grep why?\x1b[12G'); t.send('\r');
    expect(t.seen.library).toEqual(['npm test', 'git log']);
    // One write: the right prompt is still there after Enter.
    t.out('\r\n~ % \x1b[30Gmain ?\x1b[5G');
    t.send('ls -la\r'); t.out('ls -la\r\n~ % '); t.wait();
    expect(lastCommandOf(T)).toBe('ls -la');
  });

  it('typed while the prompt is still being drawn', () => {
    const t = tab('');
    t.keys('gi');
    t.out('\r~ % gi');
    t.keys('t log'); t.send('\r');
    expect(t.seen.library).toEqual(['git log']);
  });

  it('edited with the arrows or Ctrl+W: the line as it stands', () => {
    const t = tab('➜ ');
    t.keys('git stats'); t.send('\x1b[D'); t.out('\b'); t.send('u'); t.out('us\b'); t.send('\r');
    t.out('\r\n➜ ');
    t.keys('npm run tset'); t.send('\x17'); t.out('\b\b\b\b\x1b[K'); t.keys('test'); t.send('\r');
    expect(t.seen.library).toEqual(['git status', 'npm run test']);
    expect(lastCommandOf(T)).toBe('npm run test');
  });

  it('recalled, completed and menu-pasted commands; the ones nobody typed do not go to a chat', () => {
    const t = tab('➜ ');
    t.send('\x1b[A'); t.out('git log'); t.send('\r'); t.out('\r\n➜ ');
    t.menuPaste('make all'); t.out('make all'); t.send('\r'); t.out('\r\n➜ ');
    expect(t.seen.mirror).toEqual([]);
    t.keys('cd Doc'); t.send('\t'); t.out('uments/'); t.send('\r');
    expect(t.seen.library).toEqual(['git log', 'make all', 'cd Documents/']);
    expect(t.seen.mirror).toEqual(['cd Documents/']);
  });

  it('nothing on a plain Enter, nothing from a full-screen program', () => {
    const t = tab('100% done, press Enter > now');
    t.send('\r');
    t.out('\x1b[?1049h');
    t.keys('ihello :wq'); t.send('\r'); t.keys('q');
    t.out('\x1b[?1049l\r\n~ % ');
    expect(t.all()).toEqual([]);
    t.keys('npm test'); t.send('\r');
    expect(t.seen.library).toEqual(['npm test']);
    expect(lastCommandOf(T)).toBe('npm test');
  });
});

describe('agent prompts that are kept', () => {
  const box = (text: string) => `\x1b[2J\x1b[H╭${'─'.repeat(38)}╮\r\n${text}\r\n╰${'─'.repeat(38)}╯\r\n? for shortcuts`;

  it('a long prompt the agent wraps itself, with the cursor parked elsewhere', () => {
    const t = tab(box('│ ❯ '), { agent: true, cols: 40 });
    const text = 'open the settings page | then tell me what it says about the password:';
    t.hidden(text);
    t.out(box('│ ❯ open the settings page | then tell │\r\n│   me what it says about the password: │'));
    t.send('\r');
    expect(t.seen.library).toEqual([text]);
    expect(t.seen.mirror).toEqual([text]);
    expect(lastCommandOf(T)).toBe(text);
  });

  it('a prompt a busy agent draws late, typed or from the input bar, last command and listeners included', () => {
    const t = tab('Working…\r\n', { agent: true });
    const committed: string[] = [];
    const stop = subscribeCommittedCommands((_id, cmd) => { committed.push(cmd); });
    t.hidden('also run lint'); t.send('\r');
    t.wait(1000);
    expect(t.all()).toEqual([]);
    t.out('› also run lint\r\n'); t.wait();
    expect(t.seen.library).toEqual(['also run lint']);
    expect(lastCommandOf(T)).toBe('also run lint');
    t.bar('and the tests'); t.out('› and the tests\r\n'); t.wait();
    expect(t.seen.mirror).toEqual(['also run lint', 'and the tests']);
    expect(lastCommandOf(T)).toBe('and the tests');
    expect(committed).toEqual(['also run lint', 'and the tests']);
    stop();
  });

  it('the last look comes with the next line, and an older line does not replace the newer toast', () => {
    const t = tab('Working…\r\n', { agent: true });
    t.hidden('first one'); t.send('\r');
    t.out('› first one\r\n');
    t.send('n');
    expect(t.seen.library).toEqual(['first one']);
    t.hidden('ever drawn'); t.send('\r');
    t.send('x');
    t.out('› never drawn\r\n'); t.wait();
    expect(t.seen.library).toEqual(['first one']);
  });

  it('the same prompt again, a paste shown as a new label, an image path', () => {
    const t = tab('› go on\r\n', { agent: true });
    t.hidden('go on'); t.out('› go on\r\n'); t.send('\r');
    const long = 'long text '.repeat(40).trim();
    t.send(long); t.out('› [Pasted Content 400 chars]\r\n'); t.send('\r');
    t.send("'/tmp/a b.png'\r"); t.out('› [Image #1]\r\n'); t.wait();
    expect(t.seen.library).toEqual(['go on', long, "'/tmp/a b.png'"]);
  });

  it('a prompt recalled with ↑, but no menu row, question or unchanged row', () => {
    const t = tab('❯ ', { agent: true });
    t.send('\x1b[A'); t.out('fix the login page'); t.send('\r');
    t.out('\r\n│ ❯ ');
    t.send('\x1b[A'); t.out('\r│ > write the tests │'); t.send('\r');
    expect(t.seen.library).toEqual(['fix the login page', 'write the tests']);
    for (const row of ['❯ 2. No', '> Password:']) { t.out('\r\n'); t.send('\x1b[B'); t.out(row); t.send('\r'); }
    t.out('\r\n❯ old row'); t.send('\x1b[A'); t.send('\r');
    t.wait();
    expect(t.seen.library).toHaveLength(2);
    expect(t.seen.mirror).toEqual([]);
  });

  it('with a live 7501 report the last command comes with "working", or once it is drawn; also in the alternate buffer', () => {
    const t = tab('\x1b[?1049h❯ ', { agent: true });
    const committed: string[] = [];
    const stop = subscribeCommittedCommands((_id, cmd) => { committed.push(cmd); });
    noteAgentStatus(T, 'idle');
    t.keys('hello there'); t.send('\r');
    expect(lastCommandOf(T)).toBe('');
    noteAgentStatus(T, 'working');
    expect(lastCommandOf(T)).toBe('hello there');
    noteAgentStatus(T, 'idle');
    t.out('\r\n❯ '); t.hidden('drawn late'); t.send('\r');
    noteAgentStatus(T, 'working');
    expect(lastCommandOf(T)).toBe('hello there');
    t.out('drawn late\r\n'); t.wait();
    expect(lastCommandOf(T)).toBe('drawn late');
    t.out('❯ '); t.keys('/model opus'); t.send('\r');
    expect(lastCommandOf(T)).toBe('/model opus');
    expect(committed).toEqual(['hello there', 'drawn late', '/model opus']);
    expect(t.seen.library).toEqual(['hello there', 'drawn late', '/model opus']);
    stop();
  });

  it('with a live 7501 report: several lines, a paste label, Enter in the middle of a line', () => {
    const t = tab('❯ ', { agent: true });
    const submit = () => { t.send('\r'); noteAgentStatus(T, 'working'); noteAgentStatus(T, 'idle'); t.out('\r\n❯ '); };
    noteAgentStatus(T, 'idle');
    t.keys('first line'); t.send('\x1b[13;2u'); t.out('\r\n  '); t.keys('second line'); submit();
    expect(lastCommandOf(T)).toBe('first line second line');
    t.send('\x1b[200~one\rtwo\rthree\x1b[201~'); t.out('[Pasted text #1 +2 lines]'); submit();
    expect(lastCommandOf(T)).toBe('one two three');
    t.keys('fix it'); t.send('\x1b[D'); t.out('\b'); submit();
    expect(lastCommandOf(T)).toBe('fix i t');
  });
});

describe('an agent that died without clearing its live report', () => {
  it.each([['Password:', 'test'], ['Enter it: ', 'hunter2'], ['Enter it: ', '!test'], ['Enter it: ', '/test']])('%s %s', (prompt, secret) => {
    for (const [, enter] of WAYS) {
      dropLastCommand(T);
      const t = tab('❯ ', { agent: true });
      noteAgentStatus(T, 'idle');
      t.out('\r\n~ % ');
      t.keys('sudo ls'); t.send('\r'); t.out(`\r\n${prompt}`);
      enter(t, secret); t.out('\r\n~ % ');
      t.keys('claude -c'); t.send('\r'); t.out('\r\n');
      noteAgentStatus(T, 'working'); t.wait();
      expect(t.all().filter((c) => c.includes(secret))).toEqual([]);
      expect(t.seen.library[0]).toBe('sudo ls');
    }
  });
});

describe('lines zsh wraps', () => {
  /** zsh ends a full row with ` \r` and an erase, after which xterm no longer knows the row is wrapped. */
  const typeInZsh = (t: ReturnType<typeof tab>, cmd: string, cols: number, promptWidth: number) => {
    let col = promptWidth;
    for (const ch of cmd) {
      const width = /[가-힣]/.test(ch) ? 2 : 1;
      t.send(ch);
      if (col + width > cols) { t.out(`${' '.repeat(cols - col)} \r\x1b[K`); col = 0; }
      t.out(ch); col += width;
      if (col === cols) { t.out(' \r\x1b[K'); col = 0; }
    }
  };

  it.each([80, 120])('typed at %i columns: ASCII and Korean, ending before, on and after the edge', (cols) => {
    for (const unit of ['abcdefghi ', '가나다라 ', 'a가나다라 ']) {
      for (let n = cols - 8; n < cols * 2 + 4; n++) {
        const cmd = Array.from(`echo ${unit.repeat(cols)}`).slice(0, n).join('').trim();
        dropLastCommand(T);
        const t = tab('~ % ', { cols });
        typeInZsh(t, cmd, cols, 4); t.send('\r');
        expect(t.seen.library).toEqual([cmd]);
        expect(t.seen.mirror).toEqual([cmd]);
        expect(lastCommandOf(T)).toBe(cmd);
        terms.pop()?.dispose();
      }
    }
  });

  it.each([80, 120])('a prompt under a row that is full to the last of %i columns: a secret is dropped, a command kept', (cols) => {
    for (const row of ['x'.repeat(cols), '가'.repeat(cols / 2), `${'x'.repeat(cols - 4)}test`]) {
      for (const [, enter] of WAYS) {
        dropLastCommand(T);
        const t = tab(`${row}\r\nEnter it: `, { cols });
        enter(t, 'test'); t.out('\r\n'); t.wait();
        expect(t.all()).toEqual([]);
        t.out(`${row}\r\n~ % `); t.keys('git status'); t.send('\r');
        expect(t.seen.library).toEqual(['git status']);
      }
    }
  });
});

describe('suggestions and single-key answers in a shell', () => {
  const ACCEPT = ['\x1b[C', '\x1bOC', '\x1b[F', '\x1bOF', '\x05'];

  it('a suggestion accepted at the end of the line: the row as it stands', () => {
    for (const key of ACCEPT) {
      dropLastCommand(T);
      const t = tab();
      t.keys('git'); t.out(' status\x1b[7D'); t.send(key); t.out(' status'); t.send('\r');
      t.out('\r\n~ % ');
      t.keys('ls -la'); t.send(key); t.send('\r');
      expect(t.seen.library).toEqual(['git status', 'ls -la']);
    }
  });

  it('the same keys at a no-echo prompt', () => {
    for (const key of ACCEPT) {
      const t = tab('Enter it: ');
      t.hidden('test'); t.send(key); t.send('\r'); t.wait();
      expect(t.all()).toEqual([]);
    }
  });

  it.each([['q in a pager', '\r\n~ % git log\r\n:', 'q', '\r\n~ % '], ['read -q', '\r\n', 'y', '~ % ']])('%s, then a command', (_name, before, key, after) => {
    const t = tab(before);
    t.hidden(key); t.out(after);
    t.keys('git status'); t.send('\r');
    expect(t.seen.library).toEqual(['git status']);
    expect(t.seen.mirror).toEqual(['git status']);
    expect(lastCommandOf(T)).toBe('git status');
  });

  it('a secret whose prompt is printed again halfway', () => {
    const t = tab('Enter it: ');
    t.hidden('hun'); t.out('\r\nEnter it: '); t.hidden('ter2'); t.send('\r'); t.wait();
    expect(t.all()).toEqual([]);
  });
});

describe('waiting for an echo', () => {
  it('stops when the tab closes', () => {
    const t = tab('Working…\r\n', { agent: true });
    t.hidden('also run lint'); t.send('\r');
    dropLastCommand(T);
    // jsdom tells of a change in localStorage (inputBox.ts) with a timer of 0 ms. The first look is at 400.
    vi.advanceTimersByTime(0);
    expect(vi.getTimerCount()).toBe(0);
    t.out('› also run lint\r\n'); t.wait();
    expect(t.all()).toEqual([]);
  });

  it('gives up when the line scrolled out of the buffer', () => {
    const t = tab('~ % ', { rows: 3, scrollback: 0 });
    t.send('ls -la\r'); t.out('\r\n1\r\n2\r\n3\r\n~ % ls -la'); t.wait();
    expect(t.all()).toEqual([]);
  });

  it('works for keys held back during an automatic write', () => {
    const t = tab();
    const held: Array<() => void> = [];
    const send = (data: string) => held.push(() => t.send(data));
    send('p'); send('w'); send('d'); send('\r');
    for (const [i, go] of held.entries()) { go(); if (i < 3) t.out('pwd'[i]); }
    expect(t.seen.library).toEqual(['pwd']);
  });
});

describe('enqueueRemoteCommand', () => {
  it('sends one command, known token names hidden, only when mirroring is on', () => {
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
});
