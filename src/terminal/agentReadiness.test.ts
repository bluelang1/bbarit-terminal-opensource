import { describe, expect, it } from 'vitest';
import { looksLikeAgentUiReady, looksLikePlainShellPrompt, looksLikeShellScreen, stripTerminalControls, removeLastLineArtifacts, looksLikeCompiling, stripInjectedEcho } from './agentReadiness';

describe('agent readiness detection', () => {
  it('recognizes current Claude Code welcome screens', () => {
    expect(looksLikeAgentUiReady('claude', 'Claude Code\nWelcome back 조훈상이야!\nOpus 4.8 (1M context)\nClaude Max')).toBe(true);
    expect(looksLikeAgentUiReady('claude', 'Welcome to Claude\ncwd: C:/repo')).toBe(true);
  });

  it('recognizes Codex startup banners', () => {
    expect(looksLikeAgentUiReady('codex', 'OpenAI Codex (v0.141.0)\nmodel: gpt-5.5 high\ndirectory: C:/repo\npermissions: YOLO mode')).toBe(true);
  });

  it('does not treat an empty shell prompt as an agent UI', () => {
    expect(looksLikeAgentUiReady('claude', 'PS C:/repo>')).toBe(false);
    expect(looksLikeAgentUiReady('codex', 'PS C:/repo>')).toBe(false);
  });

  it('strips terminal control sequences before matching', () => {
    const raw = '\u001b[32mOpenAI Codex\u001b[0m\r\nmodel: gpt-5.5';
    expect(stripTerminalControls(raw)).toContain('OpenAI Codex');
    expect(looksLikeAgentUiReady('codex', raw)).toBe(true);
  });

  it('recognizes raw shell prompts without treating agent banners as shell prompts', () => {
    expect(looksLikePlainShellPrompt('PS C:\\Users\\test-user\\repo> ')).toBe(true);
    expect(looksLikePlainShellPrompt('PS C:\\Users\\test-user\\Documents\\projects\\gudae\\.octo-tmp\\broker-wt\r\n-1782152309382-1> ')).toBe(true);
    expect(looksLikePlainShellPrompt('C:\\Users\\test-user\\repo>')).toBe(true);
    expect(looksLikePlainShellPrompt('>>')).toBe(true);
    expect(looksLikePlainShellPrompt('OpenAI Codex (v0.141.0)\nmodel: gpt-5.5')).toBe(false);
  });

  // P1-2 (Cline VscodeTerminalProcess.ts:331). 경계값 4종: 정상/매핑/None/변조.
  describe('removeLastLineArtifacts', () => {
    it('정상: strips a single trailing prompt char + ws from only the last line', () => {
      expect(removeLastLineArtifacts('OpenAI Codex\nmodel: gpt-5.5\n$ ')).toBe('OpenAI Codex\nmodel: gpt-5.5');
      expect(removeLastLineArtifacts('hello% ')).toBe('hello');
      expect(removeLastLineArtifacts('done #')).toBe('done');
    });
    it('매핑: leaves earlier lines and inner prompt chars untouched', () => {
      expect(removeLastLineArtifacts('a > b\nc')).toBe('a > b\nc');
      expect(removeLastLineArtifacts('plain text')).toBe('plain text');
    });
    it('None: empty/whitespace input returns empty', () => {
      expect(removeLastLineArtifacts('')).toBe('');
      // @ts-expect-error guard against null at runtime
      expect(removeLastLineArtifacts(null)).toBe('');
      expect(removeLastLineArtifacts('   ')).toBe('');
    });
    it('변조: only one trailing char removed, not a run', () => {
      expect(removeLastLineArtifacts('x >>> ')).toBe('x >>'); // strips last `>` + ws only
    });
  });

  // P2-4 (Cline constants.ts:85). 경계값 4종.
  describe('looksLikeCompiling', () => {
    it('정상: marker without nullifier is compiling', () => {
      expect(looksLikeCompiling('vite v7 building for production...')).toBe(true);
      expect(looksLikeCompiling('Transpiling 42 files')).toBe(true);
    });
    it('매핑: a terminating nullifier cancels the hold', () => {
      expect(looksLikeCompiling('✓ compiled successfully')).toBe(false);
      expect(looksLikeCompiling('building... error TS2304')).toBe(false);
      expect(looksLikeCompiling('build complete')).toBe(false);
    });
    it('None: no marker / empty is not compiling', () => {
      expect(looksLikeCompiling('')).toBe(false);
      expect(looksLikeCompiling('just a normal prompt >')).toBe(false);
    });
    it('변조: ANSI-wrapped marker still detected', () => {
      expect(looksLikeCompiling('[36mCompiling[0m src/main.rs')).toBe(true);
    });
  });

  // P2-2 (Cline VscodeTerminalProcess.ts:159). 경계값 4종.
  describe('stripInjectedEcho', () => {
    it('정상: drops leading lines that echo the injected command', () => {
      const out = 'claude --dangerously-skip-permissions\nWelcome to Claude\ncwd: /repo';
      expect(stripInjectedEcho(out, 'claude --dangerously-skip-permissions')).toBe('Welcome to Claude\ncwd: /repo');
    });
    it('매핑: stops at the first non-echo line and keeps the rest intact', () => {
      const out = 'codex resume\nOpenAI Codex\ncodex resume'; // trailing match is NOT stripped
      expect(stripInjectedEcho(out, 'codex resume --last')).toBe('OpenAI Codex\ncodex resume');
    });
    it('None: no injected command returns the output unchanged', () => {
      expect(stripInjectedEcho('hello\nworld', '')).toBe('hello\nworld');
      expect(stripInjectedEcho('hello\nworld', undefined)).toBe('hello\nworld');
      expect(stripInjectedEcho('', 'x')).toBe('');
    });
    it('변조: output that is ALL echo collapses to empty', () => {
      expect(stripInjectedEcho('claude\nclaude', 'claude --foo')).toBe('');
    });
  });

  const RULE = '─'.repeat(40);
  const TYPED = '[guest Minsu] list the files, 한글 too [/guest]';
  const SHELLS = [
    'user@host %', 'user@host dir %', 'user@host dir2 % ', 'user@host:~$', 'user@host:~/dir2$ ', '(venv) user@host:~$', '[user@host dir]$', 'root@host:/#',
    'user@host ~/dir>', '➜  dir', '➜  dir git:(main)', '➜  dir git:(feat/x) ✗', 'dir git:(main) ✗', 'PS C:\\Users\\me>', 'PS /home/me> ', 'C:\\Users\\me>',
    'bash-5.2$', 'sh-3.2#', 'host%', '$', '# ', '% ', '~/dir $ ', '~/dir main ❯ ', '❯', '╰─❯', '╰─$ ',
  ];
  it.each(SHELLS)('sees a shell on the screen, empty and with a text behind the prompt: %s', (prompt) => {
    const screen = `Bye!\n\n${prompt}`;
    expect(looksLikeShellScreen(screen)).toBe(true);
    expect(looksLikeShellScreen(`${screen}\n\n`)).toBe(true);
    expect(looksLikeShellScreen(`${screen.trimEnd()} ${TYPED}`, TYPED)).toBe(true);
    // In a narrow terminal the text goes on in the next rows.
    expect(looksLikeShellScreen(`${screen.trimEnd()} ${TYPED.slice(0, 20)}\n${TYPED.slice(20)}`, TYPED)).toBe(true);
    // tmux has a row of its own below.
    expect(looksLikeShellScreen(`${screen}\n\n\n[0] 0:zsh*            "host" 12:00 29-Dec-26`)).toBe(true);
  });
  it.each([
    'user@host % ls', 'user@host dir % ls -la', 'user@host:~/dir2$ rm x', '(venv) user@host:~$ ls', '[user@host dir]$ ls', 'root@host:/# ls',
    '➜  dir ls', '➜  dir git:(main) ✗ ls', 'PS C:\\Users\\me> ls', 'C:\\Users\\me>dir', 'bash-5.2$ ls', 'sh-3.2# ls', 'host% ls', '$ ls', '# ls',
    'user@host % 7z x a.7z', 'user@host % python3', 'user@host ~/dir> claude', '~/dir $ gemini -m gemini-3-pro', '~/dir $ ls', '~/dir main ❯ ls', '❯ ls', '╰─❯ ls', '╰─$ ls',
  ])('sees a shell also with some other text behind the prompt: %s', (row) => {
    expect(looksLikeShellScreen(`Bye!\n${row}`)).toBe(true);
    // Ours is glued to it.
    expect(looksLikeShellScreen(`Bye!\n${row}${TYPED}`, TYPED)).toBe(true);
  });
  it.each([
    '› what is $ in bash', '> say # twice', '│ > user@host % ls │', '  gpt-5.5 high · 57% left · ~/dir', '~/dir · 57% left', '  context 42 % used',
    '~/dir main $ 0.12', '~/dir $ 1,204.50 · 57% left', 'me@host ~/dir > gpt-5', 'me@host ~/dir > gpt-5.5 high', '~/dir main ❯ gemini-3-pro',
    'It costs 5 $ or more','- see issue # 12', 'Total: $ 0.12', `${RULE}\n❯ ls\n${RULE}`, 'a > b', 'press ❯ to go on',
  ])('sees none in a row of an agent that has such a character in it: %s', (row) => {
    expect(looksLikeShellScreen(`Hello\n${row}`)).toBe(false);
  });
  /** `{}` is where the text goes. */
  const AGENTS: [string, string][] = [
    ['Codex', '› {}\n\n  gpt-5.5 high · 57% left · ~/dir'],
    ['Codex, the input last', 'OpenAI Codex (v0.141.0)\n\n› {}'],
    ['Codex, a share of the context last', '› {}\n\n  context used 42%'],
    ['Codex, the same with a space', '› {}\n\n  context used 42 %'],
    ['Codex in a box', '╭──────────────────╮\n│ › {} │\n╰──────────────────╯'],
    ['Codex, older', '▌ {}\n\n  ⏎ send   ⌃J newline   ⌃C quit'],
    ['Gemini', '╭──────────────────╮\n│ > {} │\n╰──────────────────╯\n~/dir (main*)  no sandbox  gemini-3-pro (99% context left)'],
    ['Claude', `${RULE}\n> {}\n${RULE}\n  ? for shortcuts`],
    ['Claude with its newer mark', `${RULE}\n❯ {}\n${RULE}\n  ? for shortcuts`],
    ['Claude, cut off below the input', `${RULE}\n❯ {}`],
    ['a lone >', '> {}'],
    ['a cost', 'done\n> {}\n  0.12$'],
    ['a share right behind a sign', '› {}\n\n  gpt-5.5 ctx=42%'],
    ['a share behind a bar', '› {}\n\n  ▓▓░42%'],
    ['a share behind an address', '› {}\n\n  me@example.com ctx=42%'],
    ['a draft that ends like a prompt', '› {} what is $'],
    ['nothing', '{}'],
  ];
  it.each(AGENTS)('sees no shell in the input line of an agent, empty and with a text in it: %s', (_, screen) => {
    expect(looksLikeShellScreen(screen.replace('{}', ''))).toBe(false);
    expect(looksLikeShellScreen(screen.replace('{}', TYPED), TYPED)).toBe(false);
  });
  it.each([
    ['fix this\n# Title', 'fix this\n  # Title'], ['run it\n$ npm test', 'run it\n  $ npm test'], ['try\nps aux > out.txt', 'try\n  ps aux > out.txt'],
  ])('asks what is before the text, not what is in its last row: %j', (typed, shown) => {
    expect(looksLikeShellScreen(`OpenAI Codex\n\n› ${shown}`, typed)).toBe(false);
    expect(looksLikeShellScreen(`Bye\nuser@host % ${shown}`, typed)).toBe(true);
    // The agent has read it and has quit.
    expect(looksLikeShellScreen(`› ${shown}\nBye\nuser@host %`, typed)).toBe(true);
  });
  it.each(['42', 'gpt-5'])('takes a prompt with %s behind it for a shell all the same when the text was typed there', (draft) => {
    expect(looksLikeShellScreen(`Bye\nuser@host % ${draft} ${TYPED}`, TYPED)).toBe(true);
  });
  it.each(['~/Project 2 %', '~/app 12 $', '(venv) ~/x 3 %'])('sees a prompt with a number in its folder when the text is behind it: %s', (prompt) => {
    expect(looksLikeShellScreen(`Bye\n${prompt} ${TYPED}`, TYPED)).toBe(true);
    expect(looksLikeShellScreen(`Bye\n${prompt} ls\n total`, 'ls\ntotal')).toBe(true);
  });
  it('sees a prompt that has the text in its folder', () => {
    expect(looksLikeShellScreen('Bye\nuser@host ~/tools %', 'tools')).toBe(true);
  });
  it('looks at the last time the text is there, not at an older one', () => {
    expect(looksLikeShellScreen(`user@host % ${TYPED}\n› ${TYPED}`, TYPED)).toBe(false);
    expect(looksLikeShellScreen(`› ${TYPED}\nBye\nuser@host % ${TYPED}`, TYPED)).toBe(true);
  });

  it('does not treat a lone `>` agent input prompt as a raw shell prompt', () => {
    // Claude Code / Codex render a single `>` input prompt. Treating it as a raw
    // shell made the broker re-inject "claude --dangerously-skip-permissions"
    // into the already-running agent on a loop.
    expect(looksLikePlainShellPrompt('>')).toBe(false);
    expect(looksLikePlainShellPrompt('> ')).toBe(false);
    expect(looksLikePlainShellPrompt('Hatching… (42s)\n>')).toBe(false);
    // PowerShell continuation (`>>`) must still be repairable.
    expect(looksLikePlainShellPrompt('>>')).toBe(true);
  });
});
