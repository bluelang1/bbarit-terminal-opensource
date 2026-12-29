// The way of a guest's request from the share server into the host's agent tab, and the only one.
// One line per terminal, one request at a time, in the order they came. The window trusts its own
// state and not the event. Everything outside is handed in (CollabQueueDeps), so all rules are here
// and can be tested without a terminal; collabQueueHost.ts connects it to the app.
import type { AgentPresence } from '../../terminal/agentPresence';
import type { AutoInputOptions, AutoInputResult, UnsentOutcome } from '../../terminal/inputGate';
import type { AgentTabState } from '../../terminal/programStatus';
import type { SharedRequest } from '../../terminal/requestHistory';
import { removeInvisible } from '../protocol';
import { checkCollabText, ownLine, REQUEST_TEXT_MAX, typedLine } from './collabText';
import type { CollabRequest, RefusedReason, RequestGate, ShareApi, SharedTab, WithdrawnRequests } from './shareApi';

/** Requests of one guest that wait at the same time. Same as in the Rust side. */
export const MAX_WAITING_PER_GUEST = 3;
/** And of all guests of a tab together. */
export const MAX_WAITING_PER_TAB = 20;
/** Texts of the host in a tab. They take no places of the guests. */
export const MAX_OWN_WAITING = 20;

type Asked = Omit<CollabRequest, 'text' | 'via'>;
/** Who wrote those. This very object, so that nothing from outside can be taken for the host's. */
const HOST: Asked['author'] = { id: 'host', name: '', invite: 'personal' };
const isOwn = ({ author }: Asked) => author === HOST;
/**
 * How long a request may be in the line, whatever it waits for. The Rust side keeps its slot for as
 * long (talk.rs), but does not say which one ended, so this window ends it by itself.
 */
export const MAX_LINE_AGE_MS = 7_200_000;
/** Between two looks at a tab whose input box is in use. */
export const RETRY_MS = 500;
/**
 * Longer than this between two looks: the timers came late (a hidden window, a computer that slept),
 * so nobody knows what was there meanwhile. Then AWAY_LIMIT_MS counts after one more look.
 */
export const LATE_LOOK_MS = 5_000;
/** For a tab that this window does not show: it may just be drawing its saved output again. */
export const AWAY_LIMIT_MS = 7_000;
/** How old the answer of `share_request_gate` may be when the first character is written. */
export const LOOK_LIMIT_MS = 1_500;
/** After Enter: how long the agent gets to report that it works. */
export const REACT_LIMIT_MS = 10_000;
/** For so long another Send of the same request counts as "I have looked, it is no shell". */
export const SHELL_OVERRIDE_MS = 10_000;

/**
 * Why the first request of the line has not gone yet, for the host to read. notRunning: no agent is there.
 * unknown: nobody knows whether one is. manual: it goes when the host sends it, and never by itself.
 * shellPrompt: the host has sent it, and the screen looks like a shell. leftover: text of a guest is in the
 * box. ownLeftover: text of the host that the app has typed is. Send does not end these two.
 */
export type WaitReason = 'working' | 'dialog' | 'box' | 'leftover' | 'typing' | 'noReaction' | 'noSubmitKey' | 'notRunning' | 'unknown'
  | 'manual' | 'shellPrompt' | 'ownLeftover';
/** A request of the line as the host sees it. */
export interface QueueRow {
  /** The id of the server. */
  id: string;
  author: { id: string; name: string; kind: 'host' | 'guest' };
  text: string;
  /** By the clock of this window. */
  cameAt: number;
  /** writing: its first character went in. owed: its text is in the box, and its Enter is owed. */
  state: 'waiting' | 'writing' | 'owed';
  /** Only for the first of the line, and only when there is a reason to name. */
  why?: WaitReason;
  /** `sendNow` of the host would take it, as of the last look. Only ever for the first of the line. */
  canSend: boolean;
}
const NO_ROWS: readonly QueueRow[] = [];

/** What the input gate asks before the first character and before Enter, and tells right before that character. */
export type TypeQuestions = Required<Pick<AutoInputOptions, 'stillWanted' | 'onWriting' | 'beforeSubmit'>>;
/** Why the line stands still and only the host can help. noSubmitKey: why the last request was refused. */
export type HoldKind = 'box' | 'noReaction' | 'noSubmitKey';

export interface CollabQueueDeps {
  /** The host's own last known state. */
  shareForTerminal(terminalId: string): SharedTab | undefined;
  /** Called when that may have changed. Returns the function that stops it. */
  subscribe(fn: () => void): () => void;
  api: Pick<ShareApi, 'requestAck' | 'requestDone' | 'requestGate' | 'ownGate'>;
  /** undefined: the terminal is not in this window, or its saved output is being written again. */
  presence(terminalId: string): AgentPresence | undefined;
  /** It is a Claude tab. In any other the input gate refuses the text of a guest, but for `manualOnly`. */
  isClaudeTab(terminalId: string): boolean;
  /** The last report of the agent. blocked: it waits for an approval or an answer. */
  agentState(terminalId: string): AgentTabState | undefined;
  isHumanTyping(terminalId: string): boolean;
  /** Text of the host may be in the input box. Ours would go out behind it, as one prompt. */
  boxMayHoldText(terminalId: string): boolean;
  /** The host says that the box is empty, for one request. The app's own input waits on until `boxTurnOver`. */
  confirmBoxEmpty(terminalId: string): void;
  /** `isUnused`: nothing was typed for that. Then text may be in the box after all. */
  boxTurnOver(terminalId: string, isUnused: boolean): void;
  /** The app does not learn there what the agent does, so only the host can tell when to send. */
  manualOnly(terminalId: string): boolean;
  /** Text of a guest is in the input box and will not be sent. Kept by the input gate. */
  hasLeftover(terminalId: string): boolean;
  /** The same of a text of the host that the app has typed. The box may hold text then, too, until the host says no. */
  hasOwnLeftover(terminalId: string): boolean;
  /** Without it a paste is read as keys, and each line break as Enter. */
  takesPastes(terminalId: string): boolean;
  /** The last rows look like a shell prompt: the same check that keeps relay notes out of shells. */
  atShellPrompt(terminalId: string): Promise<boolean>;
  /** The same for a tab that is `manualOnly`, with more kinds of prompts. `typed`: that was written there, and may stand behind the prompt. */
  looksLikeShell(terminalId: string, typed?: string): Promise<boolean>;
  /** The input gate holds a pasted text whose Enter it still owes. */
  hasUnsent(terminalId: string): boolean;
  /** Not to press the Enter that is owed for a guest's text. False: none is owed any more. */
  cancelUnsent(terminalId: string): boolean;
  /** "guest" in the language of the host. */
  guestWord(): string;
  /** Before the last look, for example to learn which key sends the text. */
  prepare(terminalId: string): Promise<void>;
  /**
   * The app knows a key that sends in this terminal. Otherwise it would press Enter, the agent would
   * make a line break of it, and the next text would go out behind this one. Asked after `prepare`.
   */
  canSubmit(terminalId: string): boolean;
  /**
   * Through the input gate. `isHostSent`: the host has pressed Send for this one, in a tab that is `manualOnly`.
   * `author` null: the host has written it. The gate asks less then, so all that matters is asked here.
   */
  type(
    terminalId: string, text: string, author: CollabRequest['author'] | null, questions: TypeQuestions, isHostSent: boolean,
  ): Promise<AutoInputResult>;
  /** This is written now, and the agent will report it as a prompt. `ownRow`: the host has written it, and this is its row. */
  noteLine(terminalId: string, line: string, ownRow?: string): void;
  record(entry: SharedRequest): void;
  update(terminalId: string, id: string, change: Pick<SharedRequest, 'status' | 'refusedReason'>): void;
  remove(terminalId: string, id: string): void;
  /** For the bar under the terminal. null: the line goes on by itself. */
  setHold(terminalId: string, hold: HoldKind | null): void;
  now(): number;
  sleep(ms: number): Promise<void>;
}

/** What became of a text that the host has put into the line. off: guests may send nothing there now. */
export type OwnAnswer = 'added' | 'invalid' | 'too-long' | 'full' | 'no-agent' | 'off';

interface Item {
  request: Asked;
  text: string;
  /** By the clock of this window. */
  cameAt: number;
  /** The server knows by now that we took it. */
  accepted: Promise<boolean>;
  asked: boolean;
  /** Ended before that. It stays so, whatever is allowed again since. */
  endedEarly?: End;
  state: QueueRow['state'];
  /** As of the last look. */
  why?: WaitReason;
  over: boolean;
  /** The agent was there while this was in the line. Then it waits when nobody knows any more. */
  sawAgent: boolean;
  awaySince?: number;
  /** It got its one more look for the terminal. */
  awayAgain?: boolean;
  /** When the last look ended. */
  lookedAt?: number;
  /**
   * Somebody pressed Send, until the look for it is over. `isBoxGiven`: that ended the mark of the box.
   * `isNoShell`: the host has read that the screen looks like a shell, and sends it all the same.
   */
  press?: { by: 'host' | 'author'; isBoxGiven: boolean; hasWritten: boolean; isNoShell: boolean };
  /** When a click found a screen that looks like a shell. Until the next click. */
  shellSeenAt?: number;
  /** A click found no key that sends. */
  hasNoKey?: boolean;
  /** Its row, until the history has it. */
  newRow?: SharedRequest;
}

interface Line {
  items: Item[];
  running: boolean;
  /** The last one that was sent, until the agent's turn is over. `worked`: it has reported work since. */
  inAgent: { at: number; worked: boolean } | null;
  hold: HoldKind | null;
  /** The agent has reported that it is free since the last look began. */
  isFreed: boolean;
  /** Ends the wait for the next look. It only comes earlier: it asks the same questions. */
  wake?: () => void;
}

const GATE_REASON = {
  paused: 'cancelled', notAllowed: 'not-allowed', shell: 'no-agent', unknown: 'no-agent', withdrawn: 'cancelled', changed: 'cancelled',
} satisfies Record<NonNullable<RequestGate['reason']>, RefusedReason>;

/** isTakenBack: by the guest who wrote it, before anything was typed. The history does not keep it. */
type End = { status: 'sent' } | { status: 'refused'; reason: Exclude<RefusedReason, 'invalid' | 'too-long' | 'rate'>; isTakenBack?: true };
const refused = (reason: Extract<End, { status: 'refused' }>['reason']): End => ({ status: 'refused', reason });
const SENT: End = { status: 'sent' };

export interface CollabQueue {
  onRequest(request: CollabRequest): void;
  /** The host has written this. It waits like all others and is typed as it is. The server knows nothing of it. */
  addOwn(terminalId: string, text: string): OwnAnswer;
  onWithdrawn(withdrawn: Pick<WithdrawnRequests, 'shareId' | 'requestIds'>): void;
  /** Each report of the agent, as it comes. */
  onAgentState(terminalId: string, state: AgentTabState): void;
  /** The host has seen that the agent did not react, and wants the next one typed. */
  goOn(terminalId: string): void;
  /** The line in its order. The same array until something in it changes (useSyncExternalStore snapshot). */
  rows(terminalId: string): readonly QueueRow[];
  /** Called when the rows of a terminal have changed. Returns the function that stops it. */
  subscribeRows(fn: () => void): () => void;
  /**
   * The host, or the guest who wrote it, takes a request out of the line. cancelled: it is not typed, or
   * gets no Enter. tooLate: it went in, or is going in now. gone: it is not in the line. The history keeps
   * what the host cancels. What its author takes back it keeps only when the text is in the box already.
   */
  cancel(terminalId: string, requestId: string, by: 'host' | 'author'): 'cancelled' | 'tooLate' | 'gone';
  /**
   * Somebody wants the first request typed now, not when the line gets to it. It goes the way of all others,
   * with the same questions, and may still not be typed (sending: it is tried once). From the host it also
   * says that the box is empty, for this one time. notNow: something is in the way that a click does not end.
   */
  sendNow(terminalId: string, requestId: string, by: 'host' | 'author'): 'sending' | 'notHead' | 'notNow' | 'gone';
  /** `sendNow` would take it right now from the author of the first request. The listeners hear when that has changed. */
  authorCanSend(terminalId: string): boolean;
  /** Nothing goes by itself there, and only the host sends. */
  manualOnly(terminalId: string): boolean;
  stop(): void;
}

export function createCollabQueue(deps: CollabQueueDeps): CollabQueue {
  const lines = new Map<string, Line>();
  /** The last ids, so that an event that comes twice is typed once. true: it was sent. */
  const seen = new Map<string, boolean>();
  /** The rows as they were told last. */
  const shown = new Map<string, readonly QueueRow[]>();
  /** Where the author of the first one could send it, as it was told last. */
  const authorsTold = new Set<string>();
  /** What was typed last in a terminal, unless it was sent. A shell may show it behind its prompt, over several rows. */
  const unsentText = new Map<string, string>();
  const rowListeners = new Set<() => void>();
  let stopped = false;
  const remember = (requestId: string, isSent: boolean) => {
    seen.set(requestId, isSent);
    if (seen.size > 500) seen.delete(seen.keys().next().value!);
  };
  const lineFor = (terminalId: string): Line => (
    lines.get(terminalId) ?? { items: [], running: false, inAgent: null, hold: null, isFreed: false });

  /**
   * Why nothing of this share may be typed now, by what this window knows itself. The author is not
   * asked for when the request has just come: the news about a new guest may still be on its way.
   */
  const notNow = (request: Asked, justCame = false): 'cancelled' | 'not-allowed' | null => {
    const { terminalId, shareId, author } = request;
    const share = deps.shareForTerminal(terminalId);
    if (stopped || !share || share.shareId !== shareId || share.state !== 'live') return 'cancelled';
    if (!share.allowRequests) return 'not-allowed';
    return justCame || isOwn(request) || share.participants.some((p) => p.id === author.id) ? null : 'cancelled';
  };
  const tooOld = (item: Item) => deps.now() - item.cameAt >= MAX_LINE_AGE_MS;
  const sawShell = ({ shellSeenAt }: Item) => shellSeenAt !== undefined && deps.now() - shellSeenAt < SHELL_OVERRIDE_MS;
  /** Whose dialog may still be open is there, also when its last report got too old. */
  const presenceOf = (terminalId: string): AgentPresence | undefined => {
    const presence = deps.presence(terminalId);
    return presence === 'unknown' && deps.agentState(terminalId) === 'blocked' ? 'running' : presence;
  };
  /** An agent is there. Where none ever says so, that is: nobody says that a shell is. */
  const isThere = (terminalId: string): boolean => {
    const presence = presenceOf(terminalId);
    return presence === 'running' || (deps.manualOnly(terminalId) && presence !== undefined && presence !== 'shell');
  };
  /** Nothing is typed into any other tab. Not into one of another agent either that reports. */
  const isTabForIt = (terminalId: string) => deps.manualOnly(terminalId) || deps.isClaudeTab(terminalId);
  /**
   * Nobody knows whether the agent is there. After ten quiet minutes the app drops the last report of
   * one that works (isProgramStatusStale), and the agent reports again later.
   */
  const lostSight = (item: Item) => item.sawAgent && presenceOf(item.request.terminalId) === 'unknown';
  /** The same and what it knows about the terminal, for the moment something is written to it. */
  const notHere = (item: Item): End | null => {
    const why = notNow(item.request);
    if (why || item.over) return refused(why ?? 'cancelled');
    const { terminalId } = item.request;
    return isTabForIt(terminalId) && isThere(terminalId) && deps.takesPastes(terminalId) ? null : refused('no-agent');
  };
  const forget = (terminalId: string, line: Line) => {
    const idle = !line.running && line.items.length === 0 && !line.inAgent;
    if (idle && lines.get(terminalId) === line) lines.delete(terminalId);
  };

  /** The last one was sent, and the agent has not said a word since, for longer than it may take. */
  const didNotReact = ({ inAgent }: Line) => !!inAgent && !inAgent.worked && deps.now() - inAgent.at >= REACT_LIMIT_MS;
  /** A click would get this typed now. The same questions as in `attempt`, without the ones that take time. */
  const canSendNow = (line: Line, item: Item, by: 'host' | 'author'): boolean => {
    const { terminalId, author } = item.request;
    const state = deps.agentState(terminalId);
    // Where the app cannot see a dialog, nor whether the agent works, that is for the host to judge.
    const isManual = deps.manualOnly(terminalId);
    return item === line.items[0] && item.asked && item.state === 'waiting' && !item.press && !tooOld(item)
      && !(by === 'author' && isOwn(item.request)) &&!notNow(item.request) && !deps.shareForTerminal(terminalId)?.participants.find((p) => p.id === author.id)?.chatMuted
      && (isManual ? by === 'host' && deps.takesPastes(terminalId) : deps.isClaudeTab(terminalId))
      && isThere(terminalId) && state !== 'blocked' && state !== 'working'
      // Only the host has seen that the agent did not react.
      && (!line.inAgent || (by === 'host' && didNotReact(line))) && !deps.hasUnsent(terminalId) && !deps.hasLeftover(terminalId)
      && !deps.hasOwnLeftover(terminalId) && !deps.isHumanTyping(terminalId)
      // With text in the box, no look has asked for the key that sends yet. The one for the click does.
      && (deps.boxMayHoldText(terminalId) ? by === 'host' : deps.canSubmit(terminalId));
  };
  const authorCanSend = (terminalId: string): boolean => {
    const line = lines.get(terminalId);
    return !!line && line.items.length > 0 && canSendNow(line, line.items[0], 'author');
  };
  /** The look for a click is over. What the host said about the box counted for that alone. */
  const endPress = (item: Item) => {
    const { press } = item;
    item.press = undefined;
    if (press?.isBoxGiven) deps.boxTurnOver(item.request.terminalId, !press.hasWritten);
  };
  /** Nobody waits for the agent's answer to the last one any more. */
  const stopWaitingForAgent = (terminalId: string, line: Line) => {
    line.inAgent = null;
    deps.setHold(terminalId, null);
  };

  /** Tells about the rows, unless they are as they were. */
  const showRows = (terminalId: string) => {
    const before = shown.get(terminalId) ?? NO_ROWS;
    const line = lines.get(terminalId);
    // Not before the server has taken our yes: until then the guest may be told no.
    const items = (line?.items ?? []).filter((item) => item.asked);
    const canSend = !!line && items.length > 0 && canSendNow(line, items[0], 'host');
    const isSame = items.length === before.length && items.every(({ request, state, why }, i) => (
      request.requestId === before[i].id && state === before[i].state && why === before[i].why && (i > 0 || canSend === before[i].canSend)));
    const authorCan = authorCanSend(terminalId);
    const isSameForAuthor = authorCan === authorsTold.has(terminalId);
    if (authorCan) authorsTold.add(terminalId); else authorsTold.delete(terminalId);
    if (isSame && isSameForAuthor) return;
    // The host sees nothing of that, so the rows stay the same array.
    if (isSame) { rowListeners.forEach((fn) => fn()); return; }
    if (items.length === 0) shown.delete(terminalId);
    else {
      shown.set(terminalId, items.map(({ request, text, cameAt, state, why }, i) => ({
        id: request.requestId,
        author: { id: request.author.id, name: request.author.name, kind: isOwn(request) ? 'host' : 'guest' },
        text, cameAt, state, ...(why && { why }),
        canSend: i === 0 && canSend,
      })));
    }
    rowListeners.forEach((fn) => fn());
  };

  /** In line while a look ended without a refusal at once: that of their own, or of the one in front of them. */
  const hasWaited = new WeakSet<Item>();
  /**
   * A guest's that the tab refused before it ever waited, and before anything was typed. The history does not
   * keep it: one a second of those would push out all that the host has there. The guest is told all the same.
   * Only for the reasons that a guest can get again and again: what the host or the server ends stays.
   */
  const isRefusedAtOnce = (item: Item, end: End) => (
    end.status === 'refused' && (end.reason === 'no-agent' || end.reason === 'no-writer')
    && !isOwn(item.request) && item.state === 'waiting' && !hasWaited.has(item));

  /** Into the history, unless it is there. */
  const addRow = (item: Item, change: Partial<SharedRequest> = {}) => {
    if (item.newRow) deps.record({ ...item.newRow, ...change });
    item.newRow = undefined;
  };
  /** Of the whole line, so that the rows come in its order. */
  const addRows = (line: Line) => { line.items.forEach((item) => addRow(item)); };

  const finish = (item: Item, end: End) => {
    if (item.over) return;
    item.over = true;
    endPress(item);
    const { terminalId, requestId } = item.request;
    const line = lines.get(terminalId);
    if (line) line.items = line.items.filter((other) => other !== item);
    if (end.status === 'sent') remember(requestId, true);
    const reason = end.status === 'refused' ? end.reason : undefined;
    const change = { status: end.status, ...(reason ? { refusedReason: reason } : {}) };
    if ((end.status === 'refused' && end.isTakenBack) || isRefusedAtOnce(item, end)) {
      if (!item.newRow) deps.remove(terminalId, requestId);
    } else if (item.newRow) addRow(item, change);
    else deps.update(terminalId, requestId, change);
    if (!isOwn(item.request)) {
      deps.api.requestDone({ requestId, status: end.status, ...(reason ? { reason } : {}) })
        .catch(() => { console.error('[Share] share_request_done failed'); });
    }
    showRows(terminalId);
  };
  /**
   * Ends it for good, wherever it is. If it is being typed right now, the questions of the gate are
   * answered with no from here on.
   */
  const endNow = (item: Item, end: End) => {
    if (!item.asked) { item.endedEarly ??= end; return; }
    if (item.state === 'owed') deps.cancelUnsent(item.request.terminalId);
    finish(item, end);
  };
  const endOld = (line: Line) => {
    for (const item of [...line.items]) if (tooOld(item)) endNow(item, refused('cancelled'));
  };

  const entered = (line: Line, terminalId: string) => {
    unsentText.delete(terminalId);
    // Nobody will tell there that its turn is over.
    line.inAgent = deps.manualOnly(terminalId) ? null : { at: deps.now(), worked: deps.agentState(terminalId) === 'working' };
  };

  /** One look. null: not now, look again after a while. */
  const attempt = async (line: Line, item: Item): Promise<End | null> => {
    const { request, text } = item;
    const { terminalId, shareId, requestId } = request;
    const stop = notNow(request);
    if (stop) return refused(stop);
    const isManual = deps.manualOnly(terminalId);
    // At once: nothing that the host does in such a tab lets it be typed later.
    if (!isManual && !deps.isClaudeTab(terminalId)) return refused('no-agent');
    const isLate = deps.now() - (item.lookedAt ?? deps.now()) >= LATE_LOOK_MS;
    /** Not now. Without a reason: nobody knows, or the next look tells. */
    const wait = (why?: WaitReason): null => { item.why = why; return null; };
    const dialogOrWork = () => wait(deps.agentState(terminalId) === 'blocked' ? 'dialog' : 'working');
    // The gate still owes an Enter: whatever is typed now would go out together with that text.
    if (deps.hasUnsent(terminalId)) return dialogOrWork();

    const presence = presenceOf(terminalId);
    if (presence === undefined) {
      item.awaySince ??= deps.now();
      if (deps.now() - item.awaySince < AWAY_LIMIT_MS) return wait();
      if (!isLate || item.awayAgain) return refused('no-writer');
      item.awayAgain = true;
      return wait();
    }
    item.awaySince = undefined;
    item.awayAgain = false;
    if (!isThere(terminalId)) {
      line.inAgent = null;
      return lostSight(item) ? wait('unknown') : refused('no-agent');
    }
    if (presence === 'running') for (const other of line.items) other.sawAgent = true;
    const state = deps.agentState(terminalId);
    // First: also in the turn of the request before, it is the host who has to answer.
    if (state === 'blocked') return wait('dialog');
    if (line.inAgent) {
      if (!didNotReact(line)) return wait('working');
      line.hold = 'noReaction';
      return wait('noReaction');
    }
    if (state === 'working') return wait('working');

    // The bar shows what is left of a guest by itself.
    if (deps.hasLeftover(terminalId)) return wait('leftover');
    if (deps.boxMayHoldText(terminalId)) {
      // The button for it is in the bar.
      line.hold = 'box';
      if (deps.hasOwnLeftover(terminalId)) return wait('ownLeftover');
      return wait(isManual && sawShell(item) ? 'shellPrompt' : item.hasNoKey && !deps.canSubmit(terminalId) ? 'noSubmitKey' : 'box');
    }
    const { press } = item;
    // Before all that is for a text that goes in now.
    if (isManual && press?.by !== 'host') {
      return wait(!deps.takesPastes(terminalId) ? 'notRunning' : sawShell(item) ? 'shellPrompt' : 'manual');
    }
    if (deps.isHumanTyping(terminalId)) return wait('typing');
    // Nobody says there that the agent has quit, for example inside tmux or ssh. The screen is all there is,
    // and the host sees it better: a second click counts more.
    const asksScreen = isManual && !press?.isNoShell;
    if (asksScreen && await deps.looksLikeShell(terminalId, unsentText.get(terminalId))) {
      item.shellSeenAt = deps.now();
      return wait('shellPrompt');
    }
    if (!isManual && await deps.atShellPrompt(terminalId)) return refused('no-agent');
    const own = isOwn(request);
    const typed = own ? ownLine(text) : typedLine(deps.guestWord(), request.author.name, text);
    if (typed === null) return refused('no-agent');
    const askGate = () => (own ? deps.api.ownGate({ shareId }) : deps.api.requestGate({ shareId, requestId }));
    await deps.prepare(terminalId);
    if (!deps.canSubmit(terminalId)) {
      // Nor is a key known while a dialog is open or without an agent, which may be so since the look above.
      if (deps.agentState(terminalId) === 'blocked') return wait('dialog');
      if (lostSight(item)) return wait('unknown');
      if (!isThere(terminalId)) return refused('no-agent');
      // Without the click it would still wait for the box, and it does again.
      if (item.press?.isBoxGiven) { item.hasNoKey = true; line.hold = 'box'; return wait('noSubmitKey'); }
      line.hold = 'noSubmitKey';
      return refused('no-writer');
    }
    const gate = await askGate();
    if (!gate.ok) return refused(GATE_REASON[gate.reason ?? 'unknown']);
    const lookedAt = deps.now();

    /** Why it ended, when it did not end by itself. */
    let stoppedBy = null as End | null;
    let lookAgain = false;
    const questions: TypeQuestions = {
      // Maybe after other automatic input that was in line before this.
      stillWanted() {
        // Nothing is written yet, so it can still wait.
        lookAgain = !item.over && !notNow(request) && lostSight(item);
        if (lookAgain) return false;
        stoppedBy = notHere(item);
        if (stoppedBy) return false;
        lookAgain = deps.now() - lookedAt > LOOK_LIMIT_MS || deps.boxMayHoldText(terminalId)
          || deps.hasLeftover(terminalId) || deps.agentState(terminalId) === 'working' || deps.agentState(terminalId) === 'blocked';
        if (!lookAgain) deps.noteLine(terminalId, typed, own ? requestId : undefined);
        return !lookAgain;
      },
      onWriting() {
        item.state = 'writing';
        item.why = undefined;
        unsentText.set(terminalId, typed);
        // From here on the gate says what is in the box.
        if (item.press) item.press.hasWritten = true;
        showRows(terminalId);
      },
      // More than a second after the text: if the agent went away meanwhile, the shell that came
      // back has read the text, and our Enter would run it.
      async beforeSubmit() {
        stoppedBy = notHere(item);
        if (stoppedBy) return false;
        // What it is when the gate stops waiting for the answer.
        stoppedBy = refused('no-agent');
        const [last, isShell] = await Promise.all([
          askGate().catch((): RequestGate => ({ ok: false, reason: 'unknown' })),
          asksScreen && deps.looksLikeShell(terminalId, typed),
        ]);
        // The text is in there, so it cannot wait for a second click. The gate marks the box,
        // and the next one waits behind that: `leftover` for text of a guest, `ownLeftover` for the host's.
        stoppedBy = !last.ok ? refused(GATE_REASON[last.reason ?? 'unknown']) : isShell ? refused('no-agent') : notHere(item);
        return !stoppedBy;
      },
    };
    deps.setHold(terminalId, null);
    // It may still wait long for other automatic input.
    addRows(line);
    const result = await deps.type(terminalId, typed, own ? null : request.author, questions, isManual && item.press?.by === 'host');
    if (lookAgain) return wait();
    if (result.ok) { entered(line, terminalId); return SENT; }
    if (result.unsent) {
      // The text is in the box and the gate presses Enter once the dialog is answered. Until then
      // it waits like the others, and can be taken back like them.
      item.state = 'owed';
      let outcome = null as UnsentOutcome | null;
      const pending = result.pending?.then((o) => { outcome = o; });
      while (pending && !outcome) {
        wait(deps.agentState(terminalId) === 'blocked' ? 'dialog' : undefined);
        showRows(terminalId);
        await Promise.race([pending, deps.sleep(RETRY_MS)]);
        if (!outcome) endOld(line);
      }
      item.state = 'writing';
      if (outcome?.outcome !== 'dropped') { entered(line, terminalId); return SENT; }
      if (outcome.why === 'gone') return refused('no-agent');
      return outcome.why === 'disposed' ? refused('no-writer') : stoppedBy ?? refused('cancelled');
    }
    if (result.reason === 'typing' || result.reason === 'blocked') {
      // Its text is in the box already: it must not be typed a second time.
      if (result.written) return refused(result.reason);
      // blocked: a dialog, or text of somebody else in the box whose Enter is owed, since the look above.
      return result.reason === 'typing' ? wait('typing') : dialogOrWork();
    }
    if (result.reason === 'cancelled') return stoppedBy ?? refused('cancelled');
    // Claude Code has quit since the look above, or an agent reports now in a tab that was sent to by hand.
    if (result.reason === 'not-claude') return refused('no-agent');
    return refused('no-writer');
  };

  const run = async (terminalId: string, line: Line) => {
    if (line.running) return;
    line.running = true;
    while (line.items.length > 0) {
      const item = line.items[0];
      if (!await item.accepted) { line.items = line.items.filter((other) => other !== item); continue; }
      endOld(line);
      if (item.over) continue;
      line.hold = null;
      line.isFreed = false;
      const { press } = item;
      let end: End | null;
      try {
        end = await attempt(line, item);
      } catch {
        end = refused('no-writer');
      }
      // One that came during this look gets a look of its own.
      if (press && item.press === press) endPress(item);
      if (end) finish(item, end); else showRows(terminalId);
      if (!end || !isRefusedAtOnce(item, end)) { line.items.forEach((other) => hasWaited.add(other)); addRows(line); }
      // That one is about a request that is over, and stays for the host to read.
      const isNews = line.hold === 'noSubmitKey';
      deps.setHold(terminalId, item.over && !isNews ? null : line.hold);
      item.lookedAt = deps.now();
      if (!item.over && !line.isFreed && !item.press) await Promise.race([deps.sleep(RETRY_MS), new Promise<void>((done) => { line.wake = done; })]);
    }
    line.running = false;
    if (line.hold !== 'noSubmitKey') deps.setHold(terminalId, null);
    forget(terminalId, line);
  };

  /** What may not be typed any more is ended at once, not when its turn comes: it could be allowed again by then. */
  const onShares = () => {
    for (const line of lines.values()) {
      for (const item of [...line.items]) {
        const why = notNow(item.request, !item.asked);
        if (why) endNow(item, refused(why));
      }
    }
  };
  const unsubscribe = deps.subscribe(onShares);

  const answer = async (requestId: string, reason?: RefusedReason): Promise<boolean> => {
    try {
      return await deps.api.requestAck({ requestId, accepted: !reason, ...(reason ? { reason } : {}) });
    } catch {
      console.error('[Share] share_request_ack failed');
      return false;
    }
  };

  return {
    onRequest(raw) {
      const { requestId, terminalId } = raw;
      const author = { ...raw.author, name: removeInvisible(raw.author.name) };
      const request = { ...raw, author };
      if (stopped || seen.has(requestId)) return;
      remember(requestId, false);

      const checked = checkCollabText(request.text, REQUEST_TEXT_MAX);
      const line = lineFor(terminalId);
      const ofGuests = line.items.filter((item) => !isOwn(item.request));
      const waiting = ofGuests.filter((item) => item.request.author.id === author.id).length;
      const full = waiting >= MAX_WAITING_PER_GUEST || ofGuests.length >= MAX_WAITING_PER_TAB;
      const why = notNow(request, true) ?? ('problem' in checked ? checked.problem : full ? 'queue-full' : null);
      if (why || 'problem' in checked) { void answer(requestId, why ?? 'invalid'); return; }

      const item: Item = {
        request, text: checked.text, cameAt: deps.now(), accepted: Promise.resolve(false), asked: false, state: 'waiting', over: false,
        sawAgent: presenceOf(terminalId) === 'running',
      };
      // In line right away: a later request must not get past it while the server is asked.
      line.items.push(item);
      lines.set(terminalId, line);
      item.accepted = answer(requestId).then((taken) => {
        // Too late: the guest was told no. Nothing is typed and nothing is kept.
        if (!taken) return false;
        item.asked = true;
        item.newRow = {
          id: requestId,
          terminalId,
          at: request.at,
          kind: 'prompt',
          author: { id: author.id, name: author.name, kind: 'guest', invite: author.invite },
          via: request.via,
          text: checked.text,
          status: 'queued',
        };
        const changed = notNow(request);
        const presence = presenceOf(terminalId);
        item.sawAgent ||= presence === 'running';
        // At once, not when its turn comes: those before it may wait for the agent to be seen again.
        const isNoAgent = !item.sawAgent && presence !== undefined && !isThere(terminalId);
        const end = item.endedEarly ?? (changed ? refused(changed) : isNoAgent ? refused('no-agent') : null);
        if (end) finish(item, end);
        else {
          // The first of the line gets its row after its first look, because it may be refused at once, and
          // those behind it not before it.
          const at = line.items.indexOf(item);
          if (at > 0 && !line.items.slice(0, at).some((other) => other.newRow)) addRow(item);
          showRows(terminalId);
        }
        return true;
      });
      void run(terminalId, line);
    },
    addOwn(terminalId, raw) {
      const at = deps.now();
      const requestId = `own-${at.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      const request: Asked = { requestId, shareId: deps.shareForTerminal(terminalId)?.shareId ?? '', terminalId, at, author: HOST };
      if (notNow(request)) return 'off';
      const checked = checkCollabText(raw, REQUEST_TEXT_MAX);
      if ('problem' in checked) return checked.problem;
      const presence = presenceOf(terminalId);
      if (!isTabForIt(terminalId) || (presence !== undefined && !isThere(terminalId))) return 'no-agent';
      const line = lineFor(terminalId);
      if (line.items.filter((item) => isOwn(item.request)).length >= MAX_OWN_WAITING) return 'full';
      line.items.push({
        request, text: checked.text, cameAt: at, accepted: Promise.resolve(true), asked: true, state: 'waiting', over: false,
        sawAgent: presence === 'running',
      });
      lines.set(terminalId, line);
      addRows(line);
      deps.record({
        id: requestId, terminalId, at, kind: 'prompt', author: { id: HOST.id, name: HOST.name, kind: 'host' }, via: 'app', text: checked.text,
        status: 'queued',
      });
      showRows(terminalId);
      void run(terminalId, line);
      return 'added';
    },
    onWithdrawn({ shareId, requestIds }) {
      for (const line of lines.values()) {
        for (const item of [...line.items]) {
          if (item.request.shareId === shareId && requestIds.includes(item.request.requestId)) endNow(item, refused('cancelled'));
        }
      }
    },
    onAgentState(terminalId, state) {
      const line = lines.get(terminalId);
      if (!line) return;
      // blocked: it asks something in the middle of its turn.
      const isFree = state !== 'working' && state !== 'blocked';
      if (line.inAgent && state === 'working') line.inAgent.worked = true;
      else if (line.inAgent?.worked && isFree) { line.inAgent = null; forget(terminalId, line); }
      // Without this the next look waits for a timer, which can take 20 seconds in a hidden window.
      if (isFree) { line.isFreed = true; line.wake?.(); }
    },
    goOn(terminalId) {
      const line = lines.get(terminalId);
      if (line) stopWaitingForAgent(terminalId, line);
    },
    rows: (terminalId) => shown.get(terminalId) ?? NO_ROWS,
    subscribeRows(fn) {
      rowListeners.add(fn);
      return () => { rowListeners.delete(fn); };
    },
    cancel(terminalId, requestId, by) {
      const line = lines.get(terminalId);
      const item = line?.items.find(({ request }) => request.requestId === requestId);
      if (!line || !item) return seen.get(requestId) ? 'tooLate' : 'gone';
      // The server lets no guest ask for that. It is no request of theirs.
      if (by === 'author' && isOwn(item.request)) return 'gone';
      if (item.state === 'writing') return 'tooLate';
      if (item.state === 'owed') {
        // The gate has pressed it already.
        if (!deps.cancelUnsent(terminalId)) return 'tooLate';
        finish(item, refused('cancelled'));
      } else endNow(item, { status: 'refused', reason: 'cancelled', ...(by === 'author' && { isTakenBack: true }) });
      // The reason in the bar was that of this one, and the next one need not wait for a timer.
      line.wake?.();
      return 'cancelled';
    },
    sendNow(terminalId, requestId, by) {
      const line = lines.get(terminalId);
      const item = line?.items.find(({ request }) => request.requestId === requestId);
      if (!line || !item) return 'gone';
      if (item !== line.items[0]) return 'notHead';
      if (!canSendNow(line, item, by)) return 'notNow';
      // Now, not at the look: what the host types from here on is in the box again.
      const isBoxGiven = by === 'host' && deps.boxMayHoldText(terminalId);
      item.press = { by, isBoxGiven, hasWritten: false, isNoShell: by === 'host' && sawShell(item) };
      item.shellSeenAt = undefined;
      if (isBoxGiven) deps.confirmBoxEmpty(terminalId);
      stopWaitingForAgent(terminalId, line);
      showRows(terminalId);
      line.wake?.();
      return 'sending';
    },
    authorCanSend,
    manualOnly: deps.manualOnly,
    stop() {
      stopped = true;
      unsubscribe();
      onShares();
    },
  };
}
