// Claude sessions a plain "Claude" tab must never pick up with `--continue`.
//
// Relay children (`agent run`, docs/AGENT_RELAY.md) and "Claude (new session)" tabs run in
// the same project folder with their own session ids, so the newest transcript in
// ~/.claude/projects/<cwd>/ is often theirs. Open tabs are known from app state; a child
// that was closed (or ran in an earlier app run) is only known from a small file:
// ~/.config/octo/claude-child-sessions.json (shared by the dev and installed app).

import { invoke } from '@tauri-apps/api/core';
import { isClaudeSessionId } from './claudeSessionDir';

export const CHILD_SESSIONS_FILE = '.config/octo/claude-child-sessions.json';
/** Newest ids kept in the file; older children are rarely the latest transcript. */
export const CHILD_SESSIONS_CAP = 500;

export type ChildSessionEntry = { id: string; at: number };

/** Entries from the file text; anything malformed is dropped, never thrown. */
export function parseChildSessions(text: string | null | undefined): ChildSessionEntry[] {
  try {
    const parsed = JSON.parse(String(text || '')) as { sessions?: unknown } | null;
    const list = Array.isArray(parsed?.sessions) ? parsed.sessions : [];
    return list.flatMap((e: unknown) => {
      const entry = e as { id?: unknown; at?: unknown } | null;
      if (!entry || !isClaudeSessionId(entry.id)) return [];
      return [{ id: entry.id.toLowerCase(), at: typeof entry.at === 'number' && Number.isFinite(entry.at) ? entry.at : 0 }];
    });
  } catch {
    return [];
  }
}

/** Add (or refresh) an id, newest first, capped. */
export function addChildSession(entries: readonly ChildSessionEntry[], id: string, now: number, cap = CHILD_SESSIONS_CAP): ChildSessionEntry[] {
  const key = id.toLowerCase();
  return [{ id: key, at: now }, ...entries.filter((e) => e.id !== key)].slice(0, cap);
}

export function serializeChildSessions(entries: readonly ChildSessionEntry[]): string {
  return `${JSON.stringify({ version: 1, sessions: entries }, null, 2)}\n`;
}

export type ChildSessionsIo = {
  getHomeDir: () => Promise<string>;
  readFile: (path: string) => Promise<string>;
  writeFile: (path: string, content: string) => Promise<void>;
};

/** The app's io: Tauri home dir and the generic read_file / write_file commands. */
export const claudeChildSessionsIo: ChildSessionsIo = {
  getHomeDir: () => invoke<string>('get_home_dir'),
  readFile: (path) => invoke<string>('read_file', { path }),
  writeFile: (path, content) => invoke<void>('write_file', { path, content }),
};

function filePath(home: string): string {
  return `${home.replace(/[\\/]+$/, '')}/${CHILD_SESSIONS_FILE}`;
}

// Ids recorded in this run: excluded even if the file write failed or is still pending.
const recordedThisRun = new Set<string>();
let writeChain: Promise<void> = Promise.resolve();

/**
 * Remember a relay child's Claude session id. Writes are serialized (read-modify-write);
 * a failure only loses the record for later app runs.
 */
export function recordClaudeChildSession(id: string, io: ChildSessionsIo, now: () => number = Date.now): Promise<void> {
  if (!isClaudeSessionId(id)) return Promise.resolve();
  recordedThisRun.add(id.toLowerCase());
  writeChain = writeChain.then(async () => {
    try {
      const path = filePath(await io.getHomeDir());
      let text = '';
      try { text = await io.readFile(path); } catch { /* first record: no file yet */ }
      await io.writeFile(path, serializeChildSessions(addChildSession(parseChildSessions(text), id, now())));
    } catch { /* keep launching; the in-memory record still applies */ }
  });
  return writeChain;
}

/** Child session ids from the file plus this run's records. A missing file is an empty list. */
export async function loadClaudeChildSessionIds(io: Pick<ChildSessionsIo, 'getHomeDir' | 'readFile'>): Promise<Set<string>> {
  const ids = new Set(recordedThisRun);
  try {
    const text = await io.readFile(filePath(await io.getHomeDir()));
    for (const e of parseChildSessions(text)) ids.add(e.id);
  } catch { /* no file yet */ }
  return ids;
}

// Session ids held by open tabs with their own session (children and "Claude (new
// session)" tabs). App registers the provider; XTerminal only reads it.
let openSessionsProvider: (() => readonly string[]) | null = null;

export function setOpenClaudeSessionsProvider(provider: (() => readonly string[]) | null): void {
  openSessionsProvider = provider;
}

export function openClaudeSessionIds(): string[] {
  try {
    return (openSessionsProvider?.() ?? []).filter(isClaudeSessionId).map((id) => id.toLowerCase());
  } catch {
    return [];
  }
}

/** Test hook: forget this run's records. */
export function resetClaudeChildSessionsForTest(): void {
  recordedThisRun.clear();
  writeChain = Promise.resolve();
  openSessionsProvider = null;
}
