/**
 * Shared remote mirroring logic. The app uses it for Discord and Slack; its Telegram mirror is
 * still the older copy in XTerminal.tsx, which has no replay guard and does not send a lost
 * screen again.
 */

import type { Terminal } from 'xterm';
import type { TerminalState } from './terminalStates';

/** What the mirror reads and keeps on a terminal. XTerminal.tsx's own state holds more. */
export type MirrorState = Pick<TerminalState,
  'term' | PlatformKey | `${PlatformKey}${'ScreenSnapshot' | 'ScreenTimer' | 'ScreenDirty' | 'ScreenFirstDirtyAt' | 'LastSent'}`
> & { replayingOutput?: boolean };

// Lazy import to break circular dependency
let _getStates: () => Map<string, MirrorState>;
export const setTerminalStatesGetter = (getter: () => Map<string, MirrorState>) => {
  _getStates = getter;
};
const getStates = (): Map<string, MirrorState> => {
  if (typeof _getStates !== 'function') return new Map();
  return _getStates();
};

// Screen-snapshot mirroring timings (ms)
const SCREEN_IDLE_FLUSH_MS = 1500;
const SCREEN_MAX_WAIT_MS = 5000;

// ── Shared utilities ──

export const filterMirrorNoise = (text: string) => {
  const lines = String(text || '').split('\n');
  const kept: string[] = [];
  let blankRun = 0;
  for (const line of lines) {
    const t = line.trim();
    if (t === '(thinking)') continue;
    if (!t) {
      blankRun++;
      if (blankRun > 1) continue;
      kept.push('');
      continue;
    }
    blankRun = 0;
    kept.push(line);
  }
  return kept.join('\n');
};

const SECRET_NAMES = [
  'OPENAI_API_KEY',
  'CONTEXT7_API_KEY',
  'TELEGRAM_BOT_TOKEN',
  'TELEGRAM_TOKEN',
  'TELEGRAM_CHAT_ID',
  'DISCORD_BOT_TOKEN',
  'DISCORD_TOKEN',
  'SLACK_BOT_TOKEN',
  'SLACK_TOKEN',
  'SLACK_APP_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN',
];
/** `NAME=value`, `NAME: value`, `"NAME": "value"`; a quoted value to its closing quote. */
const NAMED_SECRET = new RegExp(`((?:${SECRET_NAMES.join('|')})["']?\\s*[:=]\\s*)("[^"]*"|'[^']*'|[^\\s]+)`, 'gi');

/** The second layer only: hides the secrets it knows the form of, and no others (SECURITY.md). */
export const redactSecrets = (text: string) => {
  let out = (text || '').replace(NAMED_SECRET, '$1***');
  out = out.replace(/\bsk-[A-Za-z0-9_-]{10,}/g, 'sk-***');
  // Slack, GitHub, and whatever an Authorization header carries.
  out = out.replace(/\b(xox[a-z]-|xapp-)[A-Za-z0-9-]{6,}/g, '$1***');
  out = out.replace(/\b(gh[pousr]_|github_pat_)[A-Za-z0-9_.-]{6,}/g, '$1***');
  out = out.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1***');
  return out;
};

/**
 * The text of a screen that may leave this computer; every screen mirror (XTerminal.tsx's
 * Telegram one too) sends only this. Secrets go first, before the length cut here and the
 * callers' diff, so neither can split `KEY=value` and hide it from the match.
 */
export const mirrorScreenText = (screen: string, maxChars = Infinity): string => {
  const text = redactSecrets(filterMirrorNoise(screen)).replace(/\n{3,}/g, '\n\n').trimEnd();
  return text.length > maxChars ? text.slice(-maxChars) : text;
};

/**
 * The visible screen. This preserves cursor-moved UIs (menus, prompts) far better than raw chunks.
 * A line that wraps is searched for secrets as a whole, with the part that scrolled off the top:
 * row by row, only the piece next to its name would be hidden. Lines that a full-screen program
 * breaks by itself cannot be told apart from separate ones.
 */
export const readTerminalScreen = (term: Terminal): string => {
  const buf = term.buffer.active;
  const row = (y: number, trim: boolean) => buf.getLine(y)?.translateToString(trim) ?? '';
  const wrapped = (y: number) => !!buf.getLine(y)?.isWrapped;
  const end = buf.baseY + term.rows;
  const lines: string[] = [];
  for (let y = buf.baseY, last = y; y < end; y = last + 1) {
    let first = y;
    while (first > 0 && wrapped(first)) first--;
    last = y;
    while (last + 1 < end && wrapped(last + 1)) last++;
    const rows: string[] = [];
    for (let i = y; i <= last; i++) rows.push(row(i, true));
    if (first < last) {
      let whole = '';
      for (let i = first; i <= last; i++) whole += row(i, i === last);
      const hidden = redactSecrets(whole);
      // At most as much of it as the screen shows.
      if (hidden !== whole) rows.splice(0, rows.length, hidden.slice(-term.cols * rows.length));
    }
    lines.push(...rows);
  }
  return lines.join('\n');
};

// ── Platform config ──

export interface RemotePlatformConfig {
  maxChunkSize: number;        // Telegram: 3900, Discord: 1950
  /** A promise of false: the text did not go out. */
  sendFn: (text: string, channelId?: string, terminalId?: string) => void | Promise<boolean>;
  stateKey: 'telegram' | 'discord' | 'slack';
  /** A chat gets one screen in this time at most, the newest one. None by default. */
  minGapMs?: number;
  /** The messages for a text that is too long for one, in reading order. By default the bottom, then the top. */
  split?: (text: string, max: number) => string[];
  /** Where the terminal mirrors to right now. Without it, what is stored on the terminal's state. */
  link?: (terminalId: string) => PlatformState | undefined;
  /** The message made of label and text; one after the other by default. May add a few characters to maxChunkSize. */
  format?: (label: string, text: string) => string;
}

// Platform-specific state accessors
type PlatformState = {
  enabled: boolean;
  mirrorCommands: boolean;
  mirrorOutput: boolean;
  label?: string;
  chatId?: string;     // telegram
  channelId?: string;  // discord
};

type PlatformKey = 'telegram' | 'discord' | 'slack';

function getPlatformState(terminalId: string, st: MirrorState, config: RemotePlatformConfig): PlatformState | undefined {
  return config.link ? config.link(terminalId) : st[config.stateKey];
}

const labelOf = (ps: PlatformState): string => (ps.label ? `[${ps.label}] ` : '');
const joined = (label: string, text: string): string => label + text;

function getPlatformChannel(ps: PlatformState): string | undefined {
  return ps.chatId || ps.channelId;
}

// State field helpers — generic across platforms
type ScreenStateFields = {
  snapshot: string | undefined;
  timer: number | null | undefined;
  dirty: boolean | undefined;
  firstDirtyAt: number | null | undefined;
  lastSent: string | undefined;
};

function getScreenState(st: MirrorState, key: PlatformKey): ScreenStateFields {
  if (key === 'telegram') {
    return {
      snapshot: st.telegramScreenSnapshot,
      timer: st.telegramScreenTimer,
      dirty: st.telegramScreenDirty,
      firstDirtyAt: st.telegramScreenFirstDirtyAt,
      lastSent: st.telegramLastSent,
    };
  }
  if (key === 'slack') {
    return {
      snapshot: st.slackScreenSnapshot,
      timer: st.slackScreenTimer,
      dirty: st.slackScreenDirty,
      firstDirtyAt: st.slackScreenFirstDirtyAt,
      lastSent: st.slackLastSent,
    };
  }
  return {
    snapshot: st.discordScreenSnapshot,
    timer: st.discordScreenTimer,
    dirty: st.discordScreenDirty,
    firstDirtyAt: st.discordScreenFirstDirtyAt,
    lastSent: st.discordLastSent,
  };
}

function setScreenSnapshot(st: MirrorState, key: PlatformKey, val: string) {
  if (key === 'telegram') st.telegramScreenSnapshot = val;
  else if (key === 'slack') st.slackScreenSnapshot = val;
  else st.discordScreenSnapshot = val;
}

function setScreenTimer(st: MirrorState, key: PlatformKey, val: number | null) {
  if (key === 'telegram') st.telegramScreenTimer = val;
  else if (key === 'slack') st.slackScreenTimer = val;
  else st.discordScreenTimer = val;
}

function setScreenDirty(st: MirrorState, key: PlatformKey, val: boolean) {
  if (key === 'telegram') st.telegramScreenDirty = val;
  else if (key === 'slack') st.slackScreenDirty = val;
  else st.discordScreenDirty = val;
}

function setScreenFirstDirtyAt(st: MirrorState, key: PlatformKey, val: number | null) {
  if (key === 'telegram') st.telegramScreenFirstDirtyAt = val;
  else if (key === 'slack') st.slackScreenFirstDirtyAt = val;
  else st.discordScreenFirstDirtyAt = val;
}

function setLastSent(st: MirrorState, key: PlatformKey, val: string) {
  if (key === 'telegram') st.telegramLastSent = val;
  else if (key === 'slack') st.slackLastSent = val;
  else st.discordLastSent = val;
}

// ── Screen-snapshot flush ──

/** The chat that got a terminal's last screen. */
const shownIn = new WeakMap<MirrorState, Partial<Record<PlatformKey, string>>>();

export const flushRemoteScreen = (terminalId: string, config: RemotePlatformConfig) => {
  const st = getStates().get(terminalId);
  if (!st || !st.term) return;

  const { stateKey, maxChunkSize, format = joined } = config;
  const sendFn = (text: string, to: string | undefined) => config.sendFn(text, to, terminalId);
  setScreenTimer(st, stateKey, null);
  setScreenFirstDirtyAt(st, stateKey, null);
  setScreenDirty(st, stateKey, false);
  newsOf(st, stateKey).waiting = false;

  // The link may have gone since the output that set the timer.
  const ps = getPlatformState(terminalId, st, config);
  if (!ps?.enabled || !ps.mirrorOutput || st.replayingOutput) return;
  const channel = getPlatformChannel(ps);
  const shown = shownIn.get(st) ?? {};
  shownIn.set(st, shown);
  if (shown[stateKey] !== undefined && shown[stateKey] !== channel) {
    // Another chat has not seen the screen that the changes are counted from.
    setScreenSnapshot(st, stateKey, '');
    setLastSent(st, stateKey, '');
  }
  shown[stateKey] = channel;

  const trimmed = mirrorScreenText(readTerminalScreen(st.term!));

  const ss = getScreenState(st, stateKey);
  if (!trimmed || trimmed === ss.snapshot) return;

  const prev = ss.snapshot || '';
  setScreenSnapshot(st, stateKey, trimmed);

  const prevLines = prev.split('\n');
  const currLines = trimmed.split('\n');

  let diffStart = 0;
  while (diffStart < prevLines.length && diffStart < currLines.length && prevLines[diffStart] === currLines[diffStart]) {
    diffStart++;
  }

  if (diffStart >= currLines.length) return;

  const newLines = currLines.slice(diffStart);
  const newText = newLines.join('\n').replace(/^(?:[ \t]*\n)+/, '').trimEnd(); // the first line keeps its indent
  if (!newText) return;

  let payload: string;
  if (diffStart < 3 || newLines.length > currLines.length * 0.7) {
    payload = trimmed;
  } else {
    payload = newText;
  }

  if (!payload.trim()) return;

  const label = labelOf(ps);
  const maxChunk = maxChunkSize - label.length;

  const chat = `${stateKey}:${channel}`;
  const sends: Array<void | Promise<boolean>> = [];
  if (payload.length > maxChunk && config.split) {
    const parts = config.split(payload, maxChunk).map((part) => format(label, part));
    const whole = parts.join('\n');
    if (ss.lastSent === whole) return;
    setLastSent(st, stateKey, whole);
    // One after the other, so that they arrive in reading order.
    sends.push(afterEarlierScreens(chat, async () => {
      for (const part of parts) if ((await sendFn(part, channel)) === false) return false;
      return true;
    }));
  } else if (payload.length > maxChunk) {
    const bottomPayload = '...\n' + payload.slice(-maxChunk + 4);
    const topPayload = payload.slice(0, maxChunk);

    const bottomMsg = format(label, bottomPayload);
    if (ss.lastSent !== bottomMsg) {
      setLastSent(st, stateKey, bottomMsg);
      sends.push(sendFn(bottomMsg, channel));
    }
    if (topPayload.trim() && topPayload.trim() !== bottomPayload.trim()) {
      sends.push(sendFn(format(label, topPayload + '\n...'), channel));
    }
  } else {
    const msg = format(label, payload);
    if (ss.lastSent === msg) return;
    setLastSent(st, stateKey, msg);
    sends.push(afterEarlierScreens(chat, async () => (await sendFn(msg, channel)) !== false));
  }
  lastScreenAt.set(chat, Date.now());
  void Promise.all(sends).then((results) => afterSend(terminalId, st, config, !results.includes(false)));
};

/** The last screen on its way to each chat. */
const screensOnTheWay = new Map<string, Promise<boolean>>();

/** A screen of two messages takes a while; the next one must not land between them. */
const afterEarlierScreens = (chat: string, send: () => Promise<boolean>): Promise<boolean> => {
  const earlier = screensOnTheWay.get(chat);
  const sending = earlier ? earlier.then(send, send) : send();
  screensOnTheWay.set(chat, sending);
  const done = () => { if (screensOnTheWay.get(chat) === sending) screensOnTheWay.delete(chat); };
  void sending.then(done, done);
  return sending;
};

/** When each chat last got a screen, by service and chat: a link can move to another tab. */
const lastScreenAt = new Map<string, number>();

/** The shortest time between two screens when the agent just stopped to ask, or finished. */
const AGENT_NEWS_GAP_MS = 5000;
interface AgentNews { state?: string; waiting?: boolean }
/** Per terminal and service: the agent's last state, and whether the screen with that news is still to be sent. */
const agentNews = new WeakMap<MirrorState, Partial<Record<PlatformKey, AgentNews>>>();
const newsOf = (st: MirrorState, key: PlatformKey): AgentNews => {
  const all = agentNews.get(st) ?? {};
  agentNews.set(st, all);
  return (all[key] ??= {});
};

/** The agent in the tab reported its state (OSC 7501), not while saved output is replayed. */
export const noteRemoteAgentState = (terminalId: string, agentState: string, config: RemotePlatformConfig) => {
  const st = getStates().get(terminalId);
  if (!st) return;
  const news = newsOf(st, config.stateKey);
  if (news.state === agentState) return;
  news.state = agentState;
  if (agentState !== 'blocked' && agentState !== 'done') return;
  news.waiting = true;
  // The dialog is often drawn after the report: this waits for the output to settle.
  enqueueRemoteOutput(terminalId, '', config);
};

/** How long that chat must still wait for its next screen. A clock that was set back does not count. */
const gapLeft = (config: RemotePlatformConfig, channel: string | undefined, now: number, news: boolean): number => {
  const since = now - (lastScreenAt.get(`${config.stateKey}:${channel}`) ?? -Infinity);
  const gap = config.minGapMs ?? 0;
  return since < 0 ? 0 : Math.max(0, (news ? Math.min(gap, AGENT_NEWS_GAP_MS) : gap) - since);
};

/** A tab that prints nothing more is looked at again after this long, this many times in a row. */
const SCREEN_RESEND_MS = 30_000;
const SCREEN_MAX_RESENDS = 5;
const failedInARow = new WeakMap<MirrorState, Partial<Record<PlatformKey, number>>>();

/**
 * The snapshot was recorded when the send started. If it did not arrive, forget it: the next flush
 * then sends the whole screen as it is by then, not only what changed since the lost one.
 */
const afterSend = (terminalId: string, st: MirrorState, config: RemotePlatformConfig, ok: boolean) => {
  const key = config.stateKey;
  const failures = failedInARow.get(st) ?? {};
  failedInARow.set(st, failures);
  if (ok) {
    failures[key] = 0;
    return;
  }
  setScreenSnapshot(st, key, '');
  setLastSent(st, key, '');
  failures[key] = (failures[key] ?? 0) + 1;
  // With a timer set, new output is about to send the screen anyway.
  if (failures[key] > SCREEN_MAX_RESENDS || getScreenState(st, key).timer || getStates().get(terminalId) !== st) return;
  setScreenTimer(st, key, window.setTimeout(() => {
    setScreenTimer(st, key, null);
    enqueueRemoteOutput(terminalId, '', config);
  }, SCREEN_RESEND_MS));
};

// ── Enqueue output (debounced screen snapshot) ──

export const enqueueRemoteOutput = (terminalId: string, _chunk: string, config: RemotePlatformConfig) => {
  void _chunk;
  const state = getStates().get(terminalId);
  // Saved output that is replayed after a restart is not news.
  if (!state?.term || state.replayingOutput) return;

  const ps = getPlatformState(terminalId, state, config);
  if (!ps?.enabled || !ps.mirrorOutput) return;

  const ss = getScreenState(state, config.stateKey);
  setScreenDirty(state, config.stateKey, true);
  const now = Date.now();
  if (!ss.firstDirtyAt) setScreenFirstDirtyAt(state, config.stateKey, now);

  if (ss.timer) {
    clearTimeout(ss.timer);
    setScreenTimer(state, config.stateKey, null);
  }

  const firstDirty = getScreenState(state, config.stateKey).firstDirtyAt || now;
  const elapsed = now - firstDirty;
  const gap = gapLeft(config, getPlatformChannel(ps), now, !!newsOf(state, config.stateKey).waiting);
  if (elapsed >= SCREEN_MAX_WAIT_MS && gap === 0) {
    flushRemoteScreen(terminalId, config);
    return;
  }

  const remaining = Math.max(0, SCREEN_MAX_WAIT_MS - elapsed);
  const waitMs = Math.max(Math.min(SCREEN_IDLE_FLUSH_MS, remaining), gap);
  setScreenTimer(state, config.stateKey, window.setTimeout(() => flushRemoteScreen(terminalId, config), waitMs));
};

/** The terminal is closed: no screen is waiting to be sent any more. */
export const clearRemoteTimers = (state: MirrorState) => {
  for (const key of ['discord', 'slack'] as const) {
    const { timer } = getScreenState(state, key);
    if (timer) clearTimeout(timer);
    setScreenTimer(state, key, null);
  }
};

// ── Enqueue command ──

/**
 * Sends one submitted command. Raw keystrokes must never come here: they include answers to
 * no-echo prompts. Callers pass lines that libraryCapture.ts accepted as shown on screen.
 */
export const enqueueRemoteCommand = (terminalId: string, data: string, config: RemotePlatformConfig) => {
  const state = getStates().get(terminalId);
  const ps = state && getPlatformState(terminalId, state, config);
  if (!ps?.enabled || !ps.mirrorCommands) return;
  const label = labelOf(ps);
  // Secrets first: a cut could leave the value without its name.
  const cmd = redactSecrets(data.trim()).slice(-(config.maxChunkSize - label.length - 2));
  if (!cmd) return;
  void config.sendFn((config.format ?? joined)(label, `$ ${cmd}`), getPlatformChannel(ps), terminalId);
};
