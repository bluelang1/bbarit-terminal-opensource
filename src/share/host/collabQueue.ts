// The way of a guest's request from the share server into the host's agent tab, and the only one.
// One line per terminal, one request at a time, in the order they came. The window trusts its own
// state and not the event. Everything outside is handed in (CollabQueueDeps), so all rules are here
// and can be tested without a terminal; collabQueueHost.ts connects it to the app.
import type { AgentPresence } from '../../terminal/agentPresence';
import type { AutoInputOptions, AutoInputResult, UnsentOutcome } from '../../terminal/inputGate';
import type { AgentTabState } from '../../terminal/programStatus';
import type { SharedRequest } from '../../terminal/requestHistory';
import { removeInvisible } from '../protocol';
import { checkCollabText, REQUEST_TEXT_MAX, typedLine } from './collabText';
import type { CollabRequest, RefusedReason, RequestGate, ShareApi, SharedTab, WithdrawnRequests } from './shareApi';

/** Requests of one guest that wait at the same time. Same as in the Rust side. */
export const MAX_WAITING_PER_GUEST = 3;
/** And of all guests of a tab together. */
export const MAX_WAITING_PER_TAB = 20;
/** How long a request waits for the host's input box, from its first try. */
export const TYPING_LIMIT_MS = 120_000;
/** How long it waits for anything: nobody expects an older one to be typed any more. */
export const AGE_LIMIT_MS = 600_000;
/** Between two looks at a tab whose input box is in use. */
export const RETRY_MS = 500;
/**
 * Longer than this between two looks: the timers came late (a hidden window, a computer that slept),
 * so nobody knows what was there meanwhile. Then a limit that is over counts after one more look.
 */
export const LATE_LOOK_MS = 5_000;
/** For a tab that this window does not show: it may just be drawing its saved output again. */
export const AWAY_LIMIT_MS = 7_000;
/** How old the answer of `share_request_gate` may be when the first character is written. */
export const LOOK_LIMIT_MS = 1_500;
/** After Enter: how long the agent gets to report that it works. */
export const REACT_LIMIT_MS = 10_000;

/** The questions of the input gate: before the first character, and before Enter. */
export type TypeQuestions = Required<Pick<AutoInputOptions, 'stillWanted' | 'beforeSubmit'>>;
/** Why the line stands still and only the host can help. noSubmitKey: why the last request was refused. */
export type HoldKind = 'box' | 'noReaction' | 'noSubmitKey';

export interface CollabQueueDeps {
  /** The host's own last known state. */
  shareForTerminal(terminalId: string): SharedTab | undefined;
  /** Called when that may have changed. Returns the function that stops it. */
  subscribe(fn: () => void): () => void;
  api: Pick<ShareApi, 'requestAck' | 'requestDone' | 'requestGate'>;
  /** undefined: the terminal is not in this window, or its saved output is being written again. */
  presence(terminalId: string): AgentPresence | undefined;
  /** It is a Claude tab. In any other the input gate refuses the text of a guest. */
  isClaudeTab(terminalId: string): boolean;
  /** The last report of the agent. blocked: it waits for an approval or an answer. */
  agentState(terminalId: string): AgentTabState | undefined;
  isHumanTyping(terminalId: string): boolean;
  /** Text of the host may be in the input box. Ours would go out behind it, as one prompt. */
  boxMayHoldText(terminalId: string): boolean;
  /** Text of a guest is in the input box and will not be sent. Kept by the input gate. */
  hasLeftover(terminalId: string): boolean;
  /** Without it a paste is read as keys, and each line break as Enter. */
  takesPastes(terminalId: string): boolean;
  /** The last rows look like a shell prompt: the same check that keeps relay notes out of shells. */
  atShellPrompt(terminalId: string): Promise<boolean>;
  /** The input gate holds a pasted text whose Enter it still owes. */
  hasUnsent(terminalId: string): boolean;
  /** Not to press the Enter that is owed for a guest's text. */
  cancelUnsent(terminalId: string): void;
  /** "guest" in the language of the host. */
  guestWord(): string;
  /** Before the last look, for example to learn which key sends the text. */
  prepare(terminalId: string): Promise<void>;
  /**
   * The app knows a key that sends in this terminal. Otherwise it would press Enter, the agent would
   * make a line break of it, and the next text would go out behind this one. Asked after `prepare`.
   */
  canSubmit(terminalId: string): boolean;
  /** Through the input gate. */
  type(terminalId: string, text: string, author: CollabRequest['author'], questions: TypeQuestions): Promise<AutoInputResult>;
  /** This is written now, and the agent will report it as a prompt. */
  noteLine(terminalId: string, line: string): void;
  record(entry: SharedRequest): void;
  update(terminalId: string, id: string, change: Pick<SharedRequest, 'status' | 'refusedReason'>): void;
  /** For the bar under the terminal. null: the line goes on by itself. */
  setHold(terminalId: string, hold: HoldKind | null): void;
  now(): number;
  sleep(ms: number): Promise<void>;
}

interface Item {
  request: CollabRequest;
  text: string;
  /** By the clock of this window. */
  cameAt: number;
  /** The server knows by now that we took it. */
  accepted: Promise<boolean>;
  asked: boolean;
  /** Ended before that. It stays so, whatever is allowed again since. */
  endedEarly?: End;
  /** Its text is in the box, and the gate owes its Enter. */
  owed: boolean;
  over: boolean;
  firstTryAt?: number;
  awaySince?: number;
  /** It got its one more look for the terminal. */
  awayAgain?: boolean;
  /** The same for the box, after TYPING_LIMIT_MS. */
  typingAgain?: boolean;
  /** When the last look ended. */
  lookedAt?: number;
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

type End = { status: 'sent' } | { status: 'refused'; reason: Exclude<RefusedReason, 'invalid' | 'too-long' | 'rate'> };
const refused = (reason: Extract<End, { status: 'refused' }>['reason']): End => ({ status: 'refused', reason });
const SENT: End = { status: 'sent' };

export interface CollabQueue {
  onRequest(request: CollabRequest): void;
  onWithdrawn(withdrawn: Pick<WithdrawnRequests, 'shareId' | 'requestIds'>): void;
  /** Each report of the agent, as it comes. */
  onAgentState(terminalId: string, state: AgentTabState): void;
  /** The host has seen that the agent did not react, and wants the next one typed. */
  goOn(terminalId: string): void;
  stop(): void;
}

export function createCollabQueue(deps: CollabQueueDeps): CollabQueue {
  const lines = new Map<string, Line>();
  /** The last ids, so that an event that comes twice is typed once. */
  const seen = new Set<string>();
  let stopped = false;

  /**
   * Why nothing of this share may be typed now, by what this window knows itself. The author is not
   * asked for when the request has just come: the news about a new guest may still be on its way.
   */
  const notNow = ({ terminalId, shareId, author }: CollabRequest, justCame = false): 'cancelled' | 'not-allowed' | null => {
    const share = deps.shareForTerminal(terminalId);
    if (stopped || !share || share.shareId !== shareId || share.state !== 'live') return 'cancelled';
    if (!share.allowRequests) return 'not-allowed';
    return justCame || share.participants.some((p) => p.id === author.id) ? null : 'cancelled';
  };
  const tooOld = (item: Item) => deps.now() - item.cameAt >= AGE_LIMIT_MS;
  /** The same and what it knows about the terminal, for the moment something is written to it. */
  const notHere = (item: Item): End | null => {
    const why = notNow(item.request);
    if (why || item.over || tooOld(item)) return refused(why ?? 'cancelled');
    const { terminalId } = item.request;
    return deps.presence(terminalId) === 'running' && deps.takesPastes(terminalId) ? null : refused('no-agent');
  };
  const forget = (terminalId: string, line: Line) => {
    const idle = !line.running && line.items.length === 0 && !line.inAgent;
    if (idle && lines.get(terminalId) === line) lines.delete(terminalId);
  };

  const finish = (item: Item, end: End) => {
    if (item.over) return;
    item.over = true;
    const { terminalId, requestId } = item.request;
    const line = lines.get(terminalId);
    if (line) line.items = line.items.filter((other) => other !== item);
    const reason = end.status === 'refused' ? end.reason : undefined;
    deps.update(terminalId, requestId, { status: end.status, ...(reason ? { refusedReason: reason } : {}) });
    deps.api.requestDone({ requestId, status: end.status, ...(reason ? { reason } : {}) })
      .catch(() => { console.error('[Share] share_request_done failed'); });
  };
  /**
   * Ends it for good, wherever it is. If it is being typed right now, the questions of the gate are
   * answered with no from here on.
   */
  const endNow = (item: Item, end: End) => {
    if (!item.asked) { item.endedEarly ??= end; return; }
    if (item.owed) deps.cancelUnsent(item.request.terminalId);
    finish(item, end);
  };
  const endOld = (line: Line) => {
    for (const item of [...line.items]) if (tooOld(item)) endNow(item, refused('cancelled'));
  };

  const entered = (line: Line, terminalId: string) => {
    line.inAgent = { at: deps.now(), worked: deps.agentState(terminalId) === 'working' };
  };

  /** One look. null: not now, look again after a while. */
  const attempt = async (line: Line, item: Item): Promise<End | null> => {
    const { request, text } = item;
    const { terminalId, shareId, requestId } = request;
    const stop = notNow(request);
    if (stop) return refused(stop);
    // At once: nothing that the host does in such a tab lets it be typed later.
    if (!deps.isClaudeTab(terminalId)) return refused('no-agent');
    const isLate = deps.now() - (item.lookedAt ?? deps.now()) >= LATE_LOOK_MS;
    // The gate still owes an Enter: whatever is typed now would go out together with that text.
    if (deps.hasUnsent(terminalId)) return null;

    const presence = deps.presence(terminalId);
    if (presence === undefined) {
      item.awaySince ??= deps.now();
      if (deps.now() - item.awaySince < AWAY_LIMIT_MS) return null;
      if (!isLate || item.awayAgain) return refused('no-writer');
      item.awayAgain = true;
      return null;
    }
    item.awaySince = undefined;
    item.awayAgain = false;
    if (presence !== 'running') { line.inAgent = null; return refused('no-agent'); }
    const state = deps.agentState(terminalId);
    // Then it is the agent it waits for, not the host. Only AGE_LIMIT_MS counts on.
    if (line.inAgent || state === 'working') item.firstTryAt = undefined;
    if (line.inAgent) {
      if (!line.inAgent.worked && deps.now() - line.inAgent.at >= REACT_LIMIT_MS) line.hold = 'noReaction';
      return null;
    }
    if (state === 'blocked') return refused('blocked');
    if (state === 'working') return null;

    item.firstTryAt ??= deps.now();
    // Also when it is only other automatic input that keeps getting in before this.
    const isOver = deps.now() - item.firstTryAt >= TYPING_LIMIT_MS;
    if (isOver && (!isLate || item.typingAgain)) return refused('typing');
    item.typingAgain = isOver;
    const inUse = isOver ? refused('typing') : null;
    // The bar shows what is left of a guest by itself.
    if (deps.hasLeftover(terminalId)) return inUse;
    if (deps.boxMayHoldText(terminalId)) { line.hold = 'box'; return inUse; }
    if (deps.isHumanTyping(terminalId)) return inUse;
    if (await deps.atShellPrompt(terminalId)) return refused('no-agent');
    const typed = typedLine(deps.guestWord(), request.author.name, text);
    if (typed === null) return refused('no-agent');
    await deps.prepare(terminalId);
    if (!deps.canSubmit(terminalId)) {
      // Nor is a key known while a dialog is open or without an agent, which may be so since the look above.
      if (deps.agentState(terminalId) === 'blocked') return refused('blocked');
      if (deps.presence(terminalId) !== 'running') return refused('no-agent');
      line.hold = 'noSubmitKey';
      return refused('no-writer');
    }
    const gate = await deps.api.requestGate({ shareId, requestId });
    if (!gate.ok) return refused(GATE_REASON[gate.reason ?? 'unknown']);
    const lookedAt = deps.now();

    /** Why it ended, when it did not end by itself. */
    let stoppedBy = null as End | null;
    let lookAgain = false;
    const questions: TypeQuestions = {
      // Maybe after other automatic input that was in line before this.
      stillWanted() {
        stoppedBy = notHere(item);
        if (stoppedBy) return false;
        lookAgain = deps.now() - lookedAt > LOOK_LIMIT_MS || deps.boxMayHoldText(terminalId)
          || deps.agentState(terminalId) === 'working';
        if (!lookAgain) deps.noteLine(terminalId, typed);
        return !lookAgain;
      },
      // More than a second after the text: if the agent went away meanwhile, the shell that came
      // back has read the text, and our Enter would run it.
      async beforeSubmit() {
        stoppedBy = notHere(item);
        if (stoppedBy) return false;
        // What it is when the gate stops waiting for the answer.
        stoppedBy = refused('no-agent');
        const last = await deps.api.requestGate({ shareId, requestId }).catch((): RequestGate => ({ ok: false, reason: 'unknown' }));
        stoppedBy = last.ok ? notHere(item) : refused(GATE_REASON[last.reason ?? 'unknown']);
        return !stoppedBy;
      },
    };
    deps.setHold(terminalId, null);
    const result = await deps.type(terminalId, typed, request.author, questions);
    if (lookAgain) return null;
    if (result.ok) { entered(line, terminalId); return SENT; }
    if (result.unsent) {
      // The text is in the box and the gate presses Enter once the dialog is answered. Until then
      // it waits like the others, and can be taken back like them.
      item.owed = true;
      let outcome = null as UnsentOutcome | null;
      const pending = result.pending?.then((o) => { outcome = o; });
      while (pending && !outcome) {
        await Promise.race([pending, deps.sleep(RETRY_MS)]);
        if (!outcome) endOld(line);
      }
      item.owed = false;
      if (outcome?.outcome !== 'dropped') { entered(line, terminalId); return SENT; }
      if (outcome.why === 'gone') return refused('no-agent');
      return outcome.why === 'disposed' ? refused('no-writer') : stoppedBy ?? refused('cancelled');
    }
    // Its text is in the box already: it must not be typed a second time.
    if (result.reason === 'typing') return result.written ? refused('typing') : null;
    if (result.reason === 'blocked') {
      // Not a dialog but text of somebody else in the box, since the look above.
      return deps.hasUnsent(terminalId) && deps.agentState(terminalId) !== 'blocked' ? null : refused('blocked');
    }
    if (result.reason === 'cancelled') return stoppedBy ?? refused('cancelled');
    // Claude Code has quit since the look above.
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
      let end: End | null;
      try {
        end = await attempt(line, item);
      } catch {
        end = refused('no-writer');
      }
      if (end) finish(item, end);
      // That one is about a request that is over, and stays for the host to read.
      const isNews = line.hold === 'noSubmitKey';
      deps.setHold(terminalId, item.over && !isNews ? null : line.hold);
      item.lookedAt = deps.now();
      if (!item.over && !line.isFreed) await Promise.race([deps.sleep(RETRY_MS), new Promise<void>((done) => { line.wake = done; })]);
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
      seen.add(requestId);
      if (seen.size > 500) seen.delete(seen.values().next().value!);

      const checked = checkCollabText(request.text, REQUEST_TEXT_MAX);
      const line = lines.get(terminalId) ?? { items: [], running: false, inAgent: null, hold: null, isFreed: false };
      const waiting = line.items.filter((item) => item.request.author.id === author.id).length;
      const full = waiting >= MAX_WAITING_PER_GUEST || line.items.length >= MAX_WAITING_PER_TAB;
      const why = notNow(request, true) ?? ('problem' in checked ? checked.problem : full ? 'queue-full' : null);
      if (why || 'problem' in checked) { void answer(requestId, why ?? 'invalid'); return; }

      const item: Item = {
        request, text: checked.text, cameAt: deps.now(), accepted: Promise.resolve(false), asked: false, owed: false, over: false,
      };
      // In line right away: a later request must not get past it while the server is asked.
      line.items.push(item);
      lines.set(terminalId, line);
      item.accepted = answer(requestId).then((taken) => {
        // Too late: the guest was told no. Nothing is typed and nothing is kept.
        if (!taken) return false;
        item.asked = true;
        deps.record({
          id: requestId,
          terminalId,
          at: request.at,
          kind: 'prompt',
          author: { id: author.id, name: author.name, kind: 'guest', invite: author.invite },
          via: request.via,
          text: checked.text,
          status: 'queued',
        });
        const changed = notNow(request);
        const end = item.endedEarly ?? (changed && refused(changed));
        if (end) finish(item, end);
        return true;
      });
      void run(terminalId, line);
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
      if (!line) return;
      line.inAgent = null;
      deps.setHold(terminalId, null);
    },
    stop() {
      stopped = true;
      unsubscribe();
      onShares();
    },
  };
}
