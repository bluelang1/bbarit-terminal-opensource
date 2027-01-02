// How a chat is laid out, for the guest page and the host's panel alike: whose side a message is on,
// which messages belong together, and where a line with the time goes. The guest page is a bundle of
// its own, so nothing of the app may be imported here.

export interface ChatLine {
  at: number;
  room: string;
  /** The other person of a private room, where the room alone does not say who. */
  peer?: string;
  from: { id: string; name: string; host?: boolean };
}

/** `date`: the day as well. */
export type TimeLine = 'time' | 'date';

export interface ChatRow<T> {
  item: T;
  mine: boolean;
  host: boolean;
  /** The first message of a group: the name goes above it, unless it is mine. */
  starts: boolean;
  /** The line with the time in front of it, if there is one. */
  when?: TimeLine;
}

const MINUTE = 60_000;
/** Messages of one person this close to each other are one group. */
const GROUP_MS = 5 * MINUTE;
/** A longer pause than this gets a line with the time. */
const PAUSE_MS = 10 * MINUTE;

const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();

function timeLine(at: number, before: number | undefined, now: number): TimeLine | undefined {
  // The first message has no day before it to differ from: today needs no date.
  if (before === undefined) return sameDay(at, now) ? 'time' : 'date';
  if (!sameDay(at, before)) return 'date';
  // Either way: messages stay in the order they came in, also when a clock was put back.
  return Math.abs(at - before) > PAUSE_MS ? 'time' : undefined;
}

/** `items` in the order they are shown, all of one room. */
export function layoutChat<T extends ChatLine>(items: readonly T[], isMine: (item: T) => boolean, now: number = Date.now()): ChatRow<T>[] {
  return items.map((item, i) => {
    const before = i > 0 ? items[i - 1] : undefined;
    const when = timeLine(item.at, before?.at, now);
    const goesOn = !when && before
      && before.from.id === item.from.id
      // Somebody may come back under another name, which has to be seen.
      && before.from.name === item.from.name
      && before.room === item.room && before.peer === item.peer
      && Math.abs(item.at - before.at) <= GROUP_MS;
    return { item, mine: isMine(item), host: !!item.from.host, starts: !goesOn, ...(when ? { when } : {}) };
  });
}

/** The words of a line with the time. Without a `locale`: the one of the browser. */
export function timeLineText(at: number, kind: TimeLine, locale?: string): string {
  return new Date(at).toLocaleString(locale, { ...(kind === 'date' ? { dateStyle: 'medium' } : {}), timeStyle: 'short' });
}
