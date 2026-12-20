// Claude Code keeps one folder per working directory under ~/.claude/projects/
// and only `claude --continue` works when that folder already holds a session
// transcript (*.jsonl). On a brand-new project the flag makes the CLI exit with
// "No conversation found to continue", so the terminal must start without it.

/**
 * Claude Code's folder name for a cwd: every character outside [A-Za-z0-9]
 * becomes '-'. Claude encodes its physical process.cwd(), so a trailing
 * separator is stripped here; a symlinked work dir may still map elsewhere.
 */
export function encodeClaudeProjectDir(cwd: string): string {
  return String(cwd || '').replace(/[\\/]+$/, '').replace(/[^A-Za-z0-9]/g, '-');
}

export function isLocalWorkDir(workDir: string | undefined | null): workDir is string {
  const value = String(workDir || '').trim();
  return value.length > 0 && !/^ssh:\/\//i.test(value);
}

/**
 * Claude Code's per-project session folder. Sessions live under
 * `$CLAUDE_CONFIG_DIR/projects/` when that variable is set, else `~/.claude/projects/`.
 */
export function claudeProjectSessionDir(home: string, cwd: string, configDir?: string | null): string {
  const config = String(configDir || '').trim().replace(/[\\/]+$/, '');
  if (config) {
    const sep = config.includes('\\') && !config.includes('/') ? '\\' : '/';
    return `${config}${sep}projects${sep}${encodeClaudeProjectDir(cwd)}`;
  }
  const base = String(home || '').replace(/[\\/]+$/, '');
  const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/';
  return `${base}${sep}.claude${sep}projects${sep}${encodeClaudeProjectDir(cwd)}`;
}

export type DirEntryLike = { name: string; is_dir?: boolean; isDir?: boolean };

/** True when the listing holds at least one session transcript file. */
export function hasClaudeSessionFiles(entries: readonly DirEntryLike[]): boolean {
  return entries.some((entry) => !(entry.is_dir ?? entry.isDir) && /\.jsonl$/i.test(entry.name));
}

export type ClaudeContinueProbe = {
  getHomeDir: () => Promise<string>;
  readDirectory: (path: string) => Promise<readonly DirEntryLike[]>;
  /** CLAUDE_CONFIG_DIR as the app sees it; absent/empty means ~/.claude. */
  getClaudeConfigDir?: () => Promise<string | null | undefined>;
  /** Transcripts of the session folder, newest first (file mtime). Local dirs only. */
  listTranscripts?: (dir: string) => Promise<readonly ClaudeTranscript[]>;
  /** Session ids a plain tab must not continue: relay children and other tabs' own sessions. */
  excludedSessionIds?: () => Promise<Iterable<string>>;
};

/**
 * relayChild: the host found an `agent run` brief as the first user message (Rust
 * `claude_transcripts`), so it is a child's session even with no record of it (children
 * started before the record file existed). Checked for the newest transcripts only.
 */
/** hasUserMessage: false = the whole file holds no user message (nothing to resume); null/absent = not checked. */
export type ClaudeTranscript = { id: string; modifiedMs: number; relayChild?: boolean; hasUserMessage?: boolean | null };

/**
 * Session flag for a plain Claude tab (no session id of its own), given the folder's
 * transcripts newest first and the sessions it must skip. Candidates are session files
 * that are not known to be empty (hasUserMessage false) and are not excluded:
 * - the newest candidate is also the newest transcript -> `--continue` (Claude picks it);
 * - otherwise -> `--resume` the newest candidate explicitly;
 * - no candidate -> a fresh session (no flag).
 */
export function pickPlainClaudeSession(transcripts: readonly ClaudeTranscript[], excluded: ReadonlySet<string>): ClaudeSessionArgs {
  const isExcluded = (t: ClaudeTranscript) => t.relayChild === true || excluded.has(t.id.toLowerCase());
  const pick = transcripts.find((t) => isClaudeSessionId(t.id) && t.hasUserMessage !== false && !isExcluded(t));
  if (!pick) return { kind: 'none' };
  return pick === transcripts[0] ? { kind: 'continue' } : { kind: 'resume', sessionId: pick.id };
}

/** Session folder for this probe, honouring CLAUDE_CONFIG_DIR. A failed lookup falls back to ~/.claude. */
async function probeSessionDir(probe: ClaudeContinueProbe, workDir: string): Promise<string> {
  let configDir: string | null | undefined = null;
  try {
    configDir = probe.getClaudeConfigDir ? await probe.getClaudeConfigDir() : null;
  } catch {
    configDir = null;
  }
  // The home dir is only needed without CLAUDE_CONFIG_DIR.
  const home = String(configDir || '').trim() ? '' : await probe.getHomeDir();
  return claudeProjectSessionDir(home, workDir, configDir);
}

/**
 * Decide whether `--continue` is safe for this work dir. Remote (ssh://) and
 * empty work dirs keep the previous behavior and return true. A lookup failure
 * returns false: read_directory rejects on a missing folder, which is the
 * normal first-run case, and starting without the flag never breaks the launch.
 * CLAUDE_CONFIG_DIR is honoured only when the app process itself sees it
 * (a variable exported only in the shell rc is not visible here).
 */
export async function shouldContinueClaudeSession(workDir: string | undefined, probe: ClaudeContinueProbe): Promise<boolean> {
  if (!isLocalWorkDir(workDir)) return true;
  try {
    const entries = await probe.readDirectory(await probeSessionDir(probe, workDir));
    return hasClaudeSessionFiles(entries);
  } catch {
    // The projects folder does not exist yet (first ever Claude run on this
    // machine) or could not be read: read_directory rejects on a missing path.
    return false;
  }
}

/** Transcript file Claude Code writes for a session id inside the project folder. */
export function claudeSessionFileName(sessionId: string): string {
  return `${sessionId}.jsonl`;
}

export function hasClaudeSessionFile(entries: readonly DirEntryLike[], sessionId: string): boolean {
  const wanted = claudeSessionFileName(sessionId).toLowerCase();
  return entries.some((entry) => !(entry.is_dir ?? entry.isDir) && entry.name.toLowerCase() === wanted);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isClaudeSessionId(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function newClaudeSessionId(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c?.randomUUID) return c.randomUUID();
  const bytes = new Uint8Array(16);
  if (c?.getRandomValues) c.getRandomValues(bytes);
  else for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Where a tab's session id came from: 'app' = "Claude (new session)" created it (always
 * resumed), 'hook' = the SessionStart hook reported it (resumed only with resumeLastSession).
 * Ids saved before the hook existed have no source and count as 'app'.
 */
export type ClaudeSessionSource = 'app' | 'hook';

export type ClaudeSessionArgs =
  | { kind: 'resume'; sessionId: string }
  | { kind: 'new'; sessionId: string }
  | { kind: 'continue' }
  | { kind: 'none' };

/**
 * Pick the session flag for a Claude terminal:
 * - a tab with its own session id resumes that exact conversation when its
 *   transcript exists and otherwise creates it with `--session-id`, so the
 *   tab never shares a conversation with sibling tabs;
 * - a tab without an id keeps the shared "continue the latest" behavior, except that it
 *   skips relay children's and other tabs' own sessions (pickPlainClaudeSession);
 * - a hook-reported id follows resumeLastSession: off means a fresh session (no flag).
 */
export async function resolveClaudeSessionArgs(
  options: { workDir?: string; sessionId?: string | null; sessionSource?: ClaudeSessionSource | null; resumeLastSession: boolean },
  probe: ClaudeContinueProbe,
): Promise<ClaudeSessionArgs> {
  const sessionId = isClaudeSessionId(options.sessionId) ? options.sessionId : null;
  if (sessionId && options.sessionSource === 'hook' && !options.resumeLastSession) return { kind: 'none' };
  if (sessionId) {
    if (!isLocalWorkDir(options.workDir)) return { kind: 'new', sessionId };
    try {
      const entries = await probe.readDirectory(await probeSessionDir(probe, options.workDir));
      return hasClaudeSessionFile(entries, sessionId) ? { kind: 'resume', sessionId } : { kind: 'new', sessionId };
    } catch {
      return { kind: 'new', sessionId };
    }
  }
  if (!options.resumeLastSession) return { kind: 'none' };
  // Plain tab: never continue a relay child's (or another tab's own) session. Remote dirs
  // and probes without a transcript listing keep the plain `--continue` check.
  if (isLocalWorkDir(options.workDir) && probe.listTranscripts && probe.excludedSessionIds) {
    try {
      const transcripts = await probe.listTranscripts(await probeSessionDir(probe, options.workDir));
      let excluded = new Set<string>();
      try {
        excluded = new Set([...(await probe.excludedSessionIds())].map((id) => String(id).toLowerCase()));
      } catch { /* nothing known to skip */ }
      return pickPlainClaudeSession(transcripts, excluded);
    } catch {
      // Listing failed (folder missing on a first run, or an older host): fall through.
    }
  }
  return (await shouldContinueClaudeSession(options.workDir, probe)) ? { kind: 'continue' } : { kind: 'none' };
}

export function claudeSessionArgsToFlags(args: ClaudeSessionArgs): string {
  switch (args.kind) {
    case 'resume': return ` --resume ${args.sessionId}`;
    case 'new': return ` --session-id ${args.sessionId}`;
    case 'continue': return ' --continue';
    default: return '';
  }
}
