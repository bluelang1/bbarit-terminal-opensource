import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pickPlainClaudeSession, resolveClaudeSessionArgs, type ClaudeTranscript } from './claudeSessionDir';
import {
  CHILD_SESSIONS_FILE,
  addChildSession,
  loadClaudeChildSessionIds,
  mergeChildSessions,
  openClaudeSessionIds,
  parseChildSessions,
  parseChildSessionsStrict,
  recordClaudeChildSession,
  resetClaudeChildSessionsForTest,
  serializeChildSessions,
  setOpenClaudeSessionsProvider,
} from './claudeChildSessions';

const PARENT = '11111111-1111-4111-8111-111111111111';
const CHILD = '22222222-2222-4222-8222-222222222222';
const CHILD2 = '33333333-3333-4333-8333-333333333333';
const OLDER = '44444444-4444-4444-8444-444444444444';

const t = (id: string, modifiedMs: number): ClaudeTranscript => ({ id, modifiedMs });

describe('pickPlainClaudeSession', () => {
  it('keeps --continue when the newest transcript is not a child', () => {
    expect(pickPlainClaudeSession([t(PARENT, 3), t(CHILD, 2)], new Set([CHILD]))).toEqual({ kind: 'continue' });
  });

  it('resumes the newest non-child session when the newest is a child', () => {
    expect(pickPlainClaudeSession([t(CHILD, 5), t(CHILD2, 4), t(PARENT, 3), t(OLDER, 1)], new Set([CHILD, CHILD2])))
      .toEqual({ kind: 'resume', sessionId: PARENT });
  });

  it('starts fresh when every transcript is a child or none exists', () => {
    expect(pickPlainClaudeSession([t(CHILD, 5), t(CHILD2, 4)], new Set([CHILD, CHILD2]))).toEqual({ kind: 'none' });
    expect(pickPlainClaudeSession([], new Set())).toEqual({ kind: 'none' });
  });

  it('skips transcripts the host flagged as relay children even with no record', () => {
    const flagged = (id: string, modifiedMs: number): ClaudeTranscript => ({ id, modifiedMs, relayChild: true });
    expect(pickPlainClaudeSession([flagged(CHILD, 5), t(PARENT, 3)], new Set())).toEqual({ kind: 'resume', sessionId: PARENT });
    expect(pickPlainClaudeSession([flagged(CHILD, 5), flagged(CHILD2, 4)], new Set())).toEqual({ kind: 'none' });
    expect(pickPlainClaudeSession([{ ...t(PARENT, 5), relayChild: false }, flagged(CHILD, 4)], new Set())).toEqual({ kind: 'continue' });
  });

  it('matches ids case-insensitively and ignores non-session file names', () => {
    expect(pickPlainClaudeSession([t(CHILD.toUpperCase(), 5), t(PARENT, 3)], new Set([CHILD]))).toEqual({ kind: 'resume', sessionId: PARENT });
    // A newer non-session file: name the session instead of trusting --continue's pick.
    expect(pickPlainClaudeSession([t('agent-abc', 9), t(PARENT, 3)], new Set())).toEqual({ kind: 'resume', sessionId: PARENT });
  });

  it('never resumes a transcript without a user message', () => {
    const empty = (id: string, modifiedMs: number): ClaudeTranscript => ({ id, modifiedMs, hasUserMessage: false });
    // Newest is a child, next is a 278-byte title-only leftover: resume the real one after it.
    expect(pickPlainClaudeSession([t(CHILD, 9), empty(OLDER, 8), { ...t(PARENT, 3), hasUserMessage: true }], new Set([CHILD])))
      .toEqual({ kind: 'resume', sessionId: PARENT });
    expect(pickPlainClaudeSession([empty(OLDER, 8), t(PARENT, 3)], new Set())).toEqual({ kind: 'resume', sessionId: PARENT });
    expect(pickPlainClaudeSession([t(CHILD, 9), empty(OLDER, 8)], new Set([CHILD]))).toEqual({ kind: 'none' });
    // Unknown (not checked) still counts as resumable.
    expect(pickPlainClaudeSession([t(CHILD, 9), { ...t(PARENT, 3), hasUserMessage: null }], new Set([CHILD])))
      .toEqual({ kind: 'resume', sessionId: PARENT });
  });
});

describe('resolveClaudeSessionArgs for a plain tab', () => {
  const probe = (transcripts: ClaudeTranscript[] | Error, excluded: string[] | Error = []) => ({
    getHomeDir: async () => '/Users/me',
    readDirectory: async () => (transcripts instanceof Error ? Promise.reject(transcripts) : transcripts.map((x) => ({ name: `${x.id}.jsonl`, is_dir: false }))),
    listTranscripts: vi.fn(async (dir: string) => {
      expect(dir).toBe('/Users/me/.claude/projects/-Users-me-repo');
      if (transcripts instanceof Error) throw transcripts;
      return transcripts;
    }),
    excludedSessionIds: async () => {
      if (excluded instanceof Error) throw excluded;
      return excluded;
    },
  });
  const plain = { workDir: '/Users/me/repo', resumeLastSession: true };

  it('skips a relay child that wrote the latest transcript', async () => {
    expect(await resolveClaudeSessionArgs(plain, probe([t(CHILD, 9), t(PARENT, 1)], [CHILD])))
      .toEqual({ kind: 'resume', sessionId: PARENT });
  });

  it('skips an unrecorded child the host flagged from its brief', async () => {
    expect(await resolveClaudeSessionArgs(plain, probe([{ ...t(CHILD, 9), relayChild: true }, t(PARENT, 1)], [])))
      .toEqual({ kind: 'resume', sessionId: PARENT });
  });

  it('starts fresh when only children ran here', async () => {
    expect(await resolveClaudeSessionArgs(plain, probe([t(CHILD, 9)], [CHILD]))).toEqual({ kind: 'none' });
  });

  it('keeps --continue when the latest is not a child', async () => {
    expect(await resolveClaudeSessionArgs(plain, probe([t(PARENT, 9), t(CHILD, 1)], [CHILD]))).toEqual({ kind: 'continue' });
  });

  it('falls back to the plain check when the listing fails or exclusions are unknown', async () => {
    expect(await resolveClaudeSessionArgs(plain, probe(new Error('missing')))).toEqual({ kind: 'none' });
    expect(await resolveClaudeSessionArgs(plain, probe([t(CHILD, 9)], new Error('no file')))).toEqual({ kind: 'continue' });
  });

  it('leaves remote dirs and resumeLastSession off unchanged', async () => {
    const remote = probe([t(CHILD, 9)], [CHILD]);
    expect(await resolveClaudeSessionArgs({ workDir: 'ssh://host/repo', resumeLastSession: true }, remote)).toEqual({ kind: 'continue' });
    expect(remote.listTranscripts).not.toHaveBeenCalled();
    expect(await resolveClaudeSessionArgs({ workDir: '/Users/me/repo', resumeLastSession: false }, probe([t(PARENT, 9)]))).toEqual({ kind: 'none' });
  });

  it('honours CLAUDE_CONFIG_DIR for the listing', async () => {
    const seen: string[] = [];
    await resolveClaudeSessionArgs(plain, {
      getHomeDir: async () => '/Users/me',
      getClaudeConfigDir: async () => '/cfg',
      readDirectory: async () => [],
      listTranscripts: async (dir) => { seen.push(dir); return []; },
      excludedSessionIds: async () => [],
    });
    expect(seen).toEqual(['/cfg/projects/-Users-me-repo']);
  });
});

describe('child session store', () => {
  afterEach(() => resetClaudeChildSessionsForTest());

  const memoryIo = (initial?: string) => {
    const files = new Map<string, string>();
    if (initial !== undefined) files.set(`/Users/me/${CHILD_SESSIONS_FILE}`, initial);
    return {
      files,
      getHomeDir: async () => '/Users/me/',
      readFile: async (p: string) => { const v = files.get(p); if (v === undefined) throw new Error('File does not exist'); return v; },
      writeFile: async (p: string, c: string) => { files.set(p, c); },
    };
  };

  it('parses only valid entries and survives garbage', () => {
    expect(parseChildSessions('not json')).toEqual([]);
    expect(parseChildSessions(JSON.stringify({ sessions: [{ id: CHILD.toUpperCase(), at: 5 }, { id: 'x' }, null, { id: CHILD2 }] })))
      .toEqual([{ id: CHILD, at: 5 }, { id: CHILD2, at: 0 }]);
  });

  it('adds newest first, de-duplicates and caps', () => {
    const a = addChildSession([], CHILD, 1);
    const b = addChildSession(a, CHILD2, 2);
    expect(addChildSession(b, CHILD, 3)).toEqual([{ id: CHILD, at: 3 }, { id: CHILD2, at: 2 }]);
    expect(addChildSession(b, OLDER, 4, 2)).toEqual([{ id: OLDER, at: 4 }, { id: CHILD2, at: 2 }]);
  });

  it('records ids to ~/.config/octo and reads them back after a restart', async () => {
    const io = memoryIo();
    await recordClaudeChildSession(CHILD, io, () => 10);
    await recordClaudeChildSession(CHILD2, io, () => 11);
    await recordClaudeChildSession('not-a-uuid', io);
    expect(parseChildSessions(io.files.get(`/Users/me/${CHILD_SESSIONS_FILE}`))).toEqual([{ id: CHILD2, at: 11 }, { id: CHILD, at: 10 }]);
    resetClaudeChildSessionsForTest(); // a new app run: only the file is left
    expect([...(await loadClaudeChildSessionIds(io))].sort()).toEqual([CHILD, CHILD2]);
    expect(serializeChildSessions([])).toContain('"version": 1');
  });

  it('merges with ids another app wrote in between instead of dropping them', async () => {
    const io = memoryIo();
    const file = `/Users/me/${CHILD_SESSIONS_FILE}`;
    await recordClaudeChildSession(CHILD, io, () => 10);
    // The installed app rewrites the file with only its own id (it read before our write).
    io.files.set(file, serializeChildSessions([{ id: OLDER, at: 12 }]));
    await recordClaudeChildSession(CHILD2, io, () => 13);
    expect(parseChildSessions(io.files.get(file)).map((e) => e.id)).toEqual([CHILD2, OLDER, CHILD]);
    expect(mergeChildSessions([{ id: CHILD, at: 1 }, { id: OLDER, at: 5 }], [{ id: CHILD, at: 3 }], 2)).toEqual([{ id: OLDER, at: 5 }, { id: CHILD, at: 3 }]);
  });

  it('keeps a corrupt file as .bak and never overwrites an unreadable one', async () => {
    const file = `/Users/me/${CHILD_SESSIONS_FILE}`;
    const io = memoryIo('{"sessions": [ truncated');
    await recordClaudeChildSession(CHILD, io, () => 10);
    expect(io.files.get(`${file}.bak`)).toBe('{"sessions": [ truncated');
    expect(parseChildSessions(io.files.get(file))).toEqual([{ id: CHILD, at: 10 }]);
    expect(parseChildSessionsStrict('[1,2]')).toBeNull();
    expect(parseChildSessionsStrict('')).toEqual([]);

    resetClaudeChildSessionsForTest();
    const writes: string[] = [];
    const locked = { getHomeDir: async () => '/h', readFile: async () => { throw new Error('Permission denied (os error 13)'); }, writeFile: async (p: string) => { writes.push(p); } };
    await recordClaudeChildSession(CHILD2, locked);
    expect(writes).toEqual([]);
  });

  it('keeps this run\'s ids when the file cannot be written or read', async () => {
    const io = { getHomeDir: async () => '/h', readFile: async () => { throw new Error('denied'); }, writeFile: async () => { throw new Error('denied'); } };
    await recordClaudeChildSession(CHILD, io);
    expect([...(await loadClaudeChildSessionIds(io))]).toEqual([CHILD]);
  });

  it('exposes open dedicated tab sessions through the provider', () => {
    expect(openClaudeSessionIds()).toEqual([]);
    setOpenClaudeSessionsProvider(() => [CHILD.toUpperCase(), 'junk']);
    expect(openClaudeSessionIds()).toEqual([CHILD]);
  });
});

describe('App wiring', () => {
  const appSource = readFileSync(path.resolve(__dirname, '../App.tsx'), 'utf8');
  it('marks agent run children so their sessions are recorded', () => {
    expect(appSource).toMatch(/relayChild: true/);
    expect(appSource).toMatch(/options\?\.relayChild && terminal\.claudeSessionId\) void recordClaudeChildSession/);
    expect(appSource).toMatch(/setOpenClaudeSessionsProvider\(/);
  });

  it('records a relay child\'s hook-reported session (e.g. after /clear)', () => {
    expect(appSource).toMatch(/agentLinksRef\.current\.has\(report\.terminalId\)\) \{\s*void recordClaudeChildSession\(/);
  });

  it('skips the session lookup only when the startup command cannot be sent', () => {
    const xterm = readFileSync(path.resolve(__dirname, '../XTerminal.tsx'), 'utf8');
    expect(xterm).toMatch(/const attachOrBanner = !ptyAlreadyExists && \(!!recoveredPtyFor\(terminalId\) \|\| awaitingRestartBanner\(terminalId\) !== undefined\);/);
    expect(xterm).toMatch(/if \(cliType === 'claude' && willSendStartup\) \{/);
  });
});
