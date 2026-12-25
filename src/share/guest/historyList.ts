// Which requests the list shows, in which order.

import type { HistoryItem } from '../protocol';
import type { GuestStrings } from './strings';

const pad = (n: number) => String(n).padStart(2, '0');

/** `HH:mm`, with the date in front when it is not today. */
export function historyTime(at: number, now: Date = new Date()): string {
  const d = new Date(at);
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return d.toDateString() === now.toDateString() ? time : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${time}`;
}

/** Like the History tab in the app: what the app typed itself carries no person's name. */
export function senderName(item: HistoryItem, strings: GuestStrings): string {
  if (item.automatic) return strings.automatic;
  return item.host ? [item.name, strings.hostMark].filter(Boolean).join(' ') : item.name;
}

// A Mac can give Korean text taken apart into its letters.
const plain = (text: string) => text.normalize('NFC').toLowerCase();

/** The requests with all the words of `query` in their text or sender. */
export function arrangeHistory(items: readonly HistoryItem[], query: string, oldestFirst: boolean, strings: GuestStrings): HistoryItem[] {
  const words = plain(query).split(/\s+/).filter(Boolean);
  const found = items.filter(item => {
    const text = plain(`${senderName(item, strings)}\n${item.text}`);
    return words.every(word => text.includes(word));
  });
  return found.sort((a, b) => (oldestFirst ? a.at - b.at : b.at - a.at));
}

/** `text` in pieces; every second one is a word of `query`, to mark it. */
export function markWords(text: string, query: string): string[] {
  const words = plain(query).split(/\s+/).filter(Boolean);
  const lower = text.toLowerCase();
  // Letters that change their length in lower case would shift the marks.
  if (words.length === 0 || lower.length !== text.length) return [text];
  const pattern = new RegExp(`(${words.sort((a, b) => b.length - a.length).map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
  return text.split(pattern);
}
