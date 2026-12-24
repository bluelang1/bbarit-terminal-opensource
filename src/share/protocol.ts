// Messages between the share server and a guest who watches a shared terminal (stage 2 of
// docs/superpowers/specs/2026-11-23-collab-ai-typing-design.md: view only). One sample of every
// message is in protocolFixture.json; the Rust side is tested against the same samples.

export type AgentState = 'working' | 'blocked' | 'done' | 'idle';
export type Status = { state: AgentState; kind?: string };

export interface HistoryItem {
  id: string;
  /** Milliseconds since the epoch. */
  at: number;
  name: string;
  /** Sent by the person who shares the terminal. */
  host: boolean;
  /** The host's app typed it (scheduler, messenger …), not a person. */
  automatic?: boolean;
  text: string;
  /** `text` is only the beginning of the request. */
  truncated?: boolean;
}

/**
 * `slow`: this guest could not keep up with the output. `busy`: it connected too often, or there
 * are too many guests; worth trying again in a minute. `closing`: the host paused or quit, and the
 * token stays valid.
 */
export type EndReason = 'ended' | 'revoked' | 'replaced' | 'closing' | 'slow' | 'refused' | 'busy';

export type ServerMsg =
  | { t: 'hello'; v: 1; guest: string; host: string; tab: string; cli: string }
  | { t: 'snapshot'; cols: number; rows: number; decset: number[]; data: string }
  | { t: 'out'; data: string }
  | { t: 'size'; cols: number; rows: number }
  | { t: 'status'; status: Status | null }
  /** The whole list, not an addition to it. */
  | { t: 'history'; items: HistoryItem[] }
  | { t: 'end'; reason: EndReason };

/** The only message a guest ever sends in stage 2. */
export type ClientMsg = { t: 'auth'; v: 1; token: string };

export const PROTOCOL_VERSION = 1;

const AGENT_STATES: readonly string[] = ['working', 'blocked', 'done', 'idle'];
const END_REASONS: readonly string[] = ['ended', 'revoked', 'replaced', 'closing', 'slow', 'refused', 'busy'];
/** A larger grid is not a real terminal, and allocating it would hang the page. */
const MAX_GRID = 2000;
/** Largest time a Date can hold. */
const MAX_DATE_MS = 8.64e15;

type Fields = Record<string, unknown>;

const isObject = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === 'string';
const isOptionalBoolean = (v: unknown): v is boolean | undefined => v === undefined || typeof v === 'boolean';
const isGridSize = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= MAX_GRID;
const isMode = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 0xffff;

function parseHistoryItem(v: unknown): HistoryItem | null {
  if (!isObject(v)) return null;
  const { id, at, name, host, automatic, text, truncated } = v;
  if (!isString(id) || !isString(name) || !isString(text)) return null;
  if (typeof at !== 'number' || !(Math.abs(at) <= MAX_DATE_MS)) return null;
  if (typeof host !== 'boolean' || !isOptionalBoolean(automatic) || !isOptionalBoolean(truncated)) return null;
  return {
    id, at, name, host, text,
    ...(automatic === undefined ? {} : { automatic }),
    ...(truncated === undefined ? {} : { truncated }),
  };
}

function parseFields(m: Fields): ServerMsg | null {
  switch (m.t) {
    case 'hello': {
      const { guest, host, tab, cli } = m;
      if (m.v !== PROTOCOL_VERSION) return null;
      if (!isString(guest) || !isString(host) || !isString(tab) || !isString(cli)) return null;
      return { t: 'hello', v: PROTOCOL_VERSION, guest, host, tab, cli };
    }
    case 'snapshot': {
      const { cols, rows, decset, data } = m;
      if (!isGridSize(cols) || !isGridSize(rows) || !isString(data)) return null;
      if (!Array.isArray(decset) || !decset.every(isMode)) return null;
      return { t: 'snapshot', cols, rows, decset: [...decset], data };
    }
    case 'out':
      return isString(m.data) ? { t: 'out', data: m.data } : null;
    case 'size':
      return isGridSize(m.cols) && isGridSize(m.rows) ? { t: 'size', cols: m.cols, rows: m.rows } : null;
    case 'status': {
      if (m.status === null) return { t: 'status', status: null };
      if (!isObject(m.status)) return null;
      const { state, kind } = m.status;
      if (!isString(state) || (kind !== undefined && !isString(kind))) return null;
      // A state this page does not know shows nothing; keeping the previous one would be wrong.
      if (!AGENT_STATES.includes(state)) return { t: 'status', status: null };
      return { t: 'status', status: { state: state as AgentState, ...(kind === undefined ? {} : { kind }) } };
    }
    case 'history': {
      if (!Array.isArray(m.items)) return null;
      const items = m.items.map(parseHistoryItem);
      return items.every(item => item !== null) ? { t: 'history', items } : null;
    }
    case 'end':
      return isString(m.reason) && END_REASONS.includes(m.reason) ? { t: 'end', reason: m.reason as EndReason } : null;
    default:
      return null;
  }
}

/** One frame from the server, or null when it is not exactly one of the known messages. */
export function parseServerMsg(raw: unknown): ServerMsg | null {
  if (!isString(raw)) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  return isObject(value) ? parseFields(value) : null;
}
