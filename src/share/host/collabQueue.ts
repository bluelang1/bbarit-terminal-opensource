// The way of a guest's request from the share server into the host's agent tab, and the only one.
// One line per terminal, one request at a time, in the order they came. The window trusts its own
// state and not the event. Everything outside is handed in (CollabQueueDeps), so all rules are here
// and can be tested without a terminal; collabQueueHost.ts connects it to the app.
import type { AgentPresence } from '../../terminal/agentPresence';
import type { AutoInputOptions, AutoInputResult } from '../../terminal/inputGate';
import type { SharedRequest } from '../../terminal/requestHistory';
import { checkCollabText, REQUEST_TEXT_MAX, typedLine } from './collabText';
import type { CollabRequest, RefusedReason, RequestGate, ShareApi, SharedTab } from './shareApi';

/** Requests of one guest that wait at the same time. Same as in the Rust side. */
export const MAX_WAITING_PER_GUEST = 3;
/** How long a request waits for the host to stop typing, from its first try. */
export const TYPING_LIMIT_MS = 120_000;
/** Between two looks at a tab whose input box is in use. */
export const RETRY_MS = 500;
/** For a tab that this window does not show: it may just be drawing its saved output again. */
export const AWAY_LIMIT_MS = 7_000;
/** How old the answer of `share_request_gate` may be when the first character is written. */
export const LOOK_LIMIT_MS = 1_500;
/** How long the look before Enter may take. The host's keys are held back for as long. */
export const LAST_LOOK_MS = 1_500;
/** After a request was sent: how long the agent gets to say that it took it. */
export const TAKEN_LIMIT_MS = 1_500;

/** The questions of the input gate: before the first character, and before Enter. */
export type TypeQuestions = Required<Pick<AutoInputOptions, 'stillWanted' | 'beforeSubmit'>>;

export interface CollabQueueDeps {
  /** The host's own last known state. */
  shareForTerminal(terminalId: string): SharedTab | undefined;
  /** Called when that may have changed. Returns the function that stops it. */
  subscribe(fn: () => void): () => void;
  api: Pick<ShareApi, 'requestAck' | 'requestDone' | 'requestGate'>;
  /** undefined: the terminal is not in this window, or its saved output is being written again. */
  presence(terminalId: string): AgentPresence | undefined;
  /** The agent waits for an approval or an answer. */
  isBlocked(terminalId: string): boolean;
  isHumanTyping(terminalId: string): boolean;
  /** Text of the host is in the input box and not sent. Ours would go out behind it, as one prompt. */
  hasDraft(terminalId: string): boolean;
  /** Without it a paste is read as keys, and each line break as Enter. */
  takesPastes(terminalId: string): boolean;
  /** The last rows look like a shell prompt: the same check that keeps relay notes out of shells. */
  atShellPrompt(terminalId: string): Promise<boolean>;
  /** The input gate holds a pasted text whose Enter it still owes. */
  hasUnsent(terminalId: string): boolean;
  /** When the agent last took what was in its input box. 0: never seen. */
  lastSubmitAt(terminalId: string): number;
  /** "guest" in the language of the host. */
  guestWord(): string;
  /** Before the last look, for example to learn which key sends the text. */
  prepare(terminalId: string): Promise<void>;
  /** Through the input gate. */
  type(terminalId: string, text: string, questions: TypeQuestions): Promise<AutoInputResult>;
  record(entry: SharedRequest): void;
  /** `typed`: what the agent was given for it. */
  update(terminalId: string, id: string, change: Pick<SharedRequest, 'status' | 'refusedReason'>, typed?: string): void;
  now(): number;
  sleep(ms: number): Promise<void>;
}

interface Item {
  request: CollabRequest;
  text: string;
  /** With the label in front, once it was handed to the gate. */
  typed?: string;
  /** The server knows by now that we took it. */
  accepted: Promise<boolean>;
  asked: boolean;
  /** Its text is on its way into the terminal, so only the gate knows how it ends. */
  typing: boolean;
  over: boolean;
  firstTryAt?: number;
  awaySince?: number;
}

interface Line {
  items: Item[];
  running: boolean;
  /**
   * Since when text of a guest may be left in the input box without anybody owing its Enter. The
   * next text would be pasted behind it, and two people's words would go out as one prompt.
   */
  leftoverSince: number | null;
  /** When Enter was pressed for the last one, until the agent took it or had the time to. */
  sentAt: number | null;
}

const GATE_REASON = {
  paused: 'cancelled', notAllowed: 'not-allowed', shell: 'no-agent', unknown: 'no-agent',
} satisfies Record<NonNullable<RequestGate['reason']>, RefusedReason>;

type End = { status: 'sent' } | { status: 'refused'; reason: Exclude<RefusedReason, 'invalid' | 'too-long' | 'rate'> };
const refused = (reason: Extract<End, { status: 'refused' }>['reason']): End => ({ status: 'refused', reason });
const SENT: End = { status: 'sent' };

export interface CollabQueue {
  onRequest(request: CollabRequest): void;
  stop(): void;
}

export function createCollabQueue(deps: CollabQueueDeps): CollabQueue {
  const lines = new Map<string, Line>();
  /** The last ids, so that an event that comes twice is typed once. */
  const seen = new Set<string>();
  let stopped = false;

  /** Why nothing of this share may be typed now, by what this window knows itself. */
  const notNow = ({ terminalId, shareId }: CollabRequest): 'cancelled' | 'not-allowed' | null => {
    const share = deps.shareForTerminal(terminalId);
    if (stopped || !share || share.shareId !== shareId || share.state !== 'live') return 'cancelled';
    return share.allowRequests ? null : 'not-allowed';
  };
  /** The same and what it knows about the terminal, for the moment something is written to it. */
  const notHere = (request: CollabRequest): End | null => {
    const why = notNow(request);
    if (why) return refused(why);
    const { terminalId } = request;
    return deps.presence(terminalId) === 'running' && deps.takesPastes(terminalId) ? null : refused('no-agent');
  };
  /** The agent has had the time to take the request before. */
  const taken = (terminalId: string, line: Line) => line.sentAt === null
    || deps.lastSubmitAt(terminalId) > line.sentAt || deps.now() - line.sentAt >= TAKEN_LIMIT_MS;

  const finish = (item: Item, end: End) => {
    if (item.over) return;
    item.over = true;
    const { terminalId, requestId } = item.request;
    const line = lines.get(terminalId);
    if (line) line.items = line.items.filter((other) => other !== item);
    const reason = end.status === 'refused' ? end.reason : undefined;
    deps.update(terminalId, requestId, { status: end.status, ...(reason ? { refusedReason: reason } : {}) }, item.typed);
    deps.api.requestDone({ requestId, status: end.status, ...(reason ? { reason } : {}) })
      .catch(() => { console.error('[Share] share_request_done failed'); });
  };

  /** One look. null: not now, look again after a while. */
  const attempt = async (line: Line, item: Item): Promise<End | null> => {
    const { request, text } = item;
    const { terminalId, shareId } = request;
    const stop = notNow(request);
    if (stop) return refused(stop);
    // The gate still owes an Enter: whatever is typed now would go out together with that text.
    if (deps.hasUnsent(terminalId) || !taken(terminalId, line)) return null;
    line.sentAt = null;
    item.firstTryAt ??= deps.now();
    const tooLong = deps.now() - item.firstTryAt >= TYPING_LIMIT_MS;

    const presence = deps.presence(terminalId);
    if (presence === undefined) {
      item.awaySince ??= deps.now();
      return deps.now() - item.awaySince >= AWAY_LIMIT_MS ? refused('no-writer') : null;
    }
    item.awaySince = undefined;
    // The input box went away with the agent.
    if (presence !== 'running') { line.leftoverSince = null; return refused('no-agent'); }
    if (deps.isBlocked(terminalId)) return refused('blocked');
    if (line.leftoverSince !== null) {
      if (deps.lastSubmitAt(terminalId) <= line.leftoverSince) return tooLong ? refused('typing') : null;
      line.leftoverSince = null;
    }
    if (deps.isHumanTyping(terminalId) || deps.hasDraft(terminalId)) return tooLong ? refused('typing') : null;
    if (await deps.atShellPrompt(terminalId)) return refused('no-agent');
    await deps.prepare(terminalId);
    const gate = await deps.api.requestGate({ shareId });
    if (!gate.ok) return refused(GATE_REASON[gate.reason ?? 'unknown']);
    const lookedAt = deps.now();

    /** Why it ended, when it did not end by itself. */
    let stoppedBy = null as End | null;
    let lookAgain = false;
    const questions: TypeQuestions = {
      // Maybe after other automatic input that was in line before this.
      stillWanted() {
        stoppedBy = item.over ? refused('cancelled') : notHere(request);
        lookAgain = !stoppedBy && (deps.now() - lookedAt > LOOK_LIMIT_MS || deps.hasDraft(terminalId));
        item.typing = !stoppedBy && !lookAgain;
        return item.typing;
      },
      // More than a second after the text: if the agent went away meanwhile, the shell that came
      // back has read the text, and our Enter would run it.
      async beforeSubmit() {
        stoppedBy = notHere(request);
        if (stoppedBy) return false;
        const last = await Promise.race([
          deps.api.requestGate({ shareId }).catch((): RequestGate => ({ ok: false, reason: 'unknown' })),
          deps.sleep(LAST_LOOK_MS).then((): RequestGate => ({ ok: false, reason: 'unknown' })),
        ]);
        stoppedBy = last.ok ? notHere(request) : refused(GATE_REASON[last.reason ?? 'unknown']);
        return !stoppedBy;
      },
    };
    const typed = typedLine(deps.guestWord(), request.author.name, text);
    if (typed === null) return refused('no-agent');
    item.typed = typed;
    const result = await deps.type(terminalId, item.typed, questions);
    if (lookAgain) return null;
    if (result.ok) { line.sentAt = deps.now(); return SENT; }
    if (result.unsent) {
      // The text is in the box and the gate presses Enter once the dialog is answered. For the
      // guest it is sent; the next in line waits until the gate is done with it.
      finish(item, SENT);
      const outcome = await result.pending;
      if (outcome?.outcome !== 'dropped') line.sentAt = deps.now();
      else if (outcome.why !== 'gone') line.leftoverSince = deps.now();
      return SENT;
    }
    const started = item.typing;
    if (started) line.leftoverSince = deps.now();
    if (result.reason === 'typing') return tooLong ? refused('typing') : null;
    if (result.reason === 'blocked') {
      // Not a dialog but text of somebody else in the box, since the look above.
      return deps.hasUnsent(terminalId) && !deps.isBlocked(terminalId) ? null : refused('blocked');
    }
    if (result.reason === 'cancelled') return stoppedBy ?? refused('cancelled');
    return refused('no-writer');
  };

  const run = async (terminalId: string, line: Line) => {
    if (line.running) return;
    line.running = true;
    while (line.items.length > 0) {
      const item = line.items[0];
      if (!await item.accepted) { line.items = line.items.filter((other) => other !== item); continue; }
      if (item.over) continue;
      let end: End | null;
      try {
        end = await attempt(line, item);
      } catch {
        end = refused('no-writer');
      }
      if (end) finish(item, end);
      else if (!item.over) await deps.sleep(RETRY_MS);
    }
    line.running = false;
    if (line.leftoverSince === null && taken(terminalId, line) && lines.get(terminalId) === line) lines.delete(terminalId);
  };

  /** What waits is told at once, not when its turn comes. */
  const onShares = () => {
    for (const line of lines.values()) {
      for (const item of [...line.items]) {
        const why = item.asked && !item.typing && notNow(item.request);
        if (why) finish(item, refused(why));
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
    onRequest(request) {
      const { requestId, terminalId, author } = request;
      if (stopped || seen.has(requestId)) return;
      seen.add(requestId);
      if (seen.size > 500) seen.delete(seen.values().next().value!);

      const checked = checkCollabText(request.text, REQUEST_TEXT_MAX);
      const line = lines.get(terminalId) ?? { items: [], running: false, leftoverSince: null, sentAt: null };
      const waiting = line.items.filter((item) => item.request.author.id === author.id).length;
      const why = notNow(request) ?? ('problem' in checked ? checked.problem : waiting >= MAX_WAITING_PER_GUEST ? 'queue-full' : null);
      if (why || 'problem' in checked) { void answer(requestId, why ?? 'invalid'); return; }

      const item: Item = { request, text: checked.text, accepted: Promise.resolve(false), asked: false, typing: false, over: false };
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
        if (changed) finish(item, refused(changed));
        return true;
      });
      void run(terminalId, line);
    },
    stop() {
      stopped = true;
      unsubscribe();
      onShares();
    },
  };
}
