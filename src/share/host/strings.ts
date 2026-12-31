// The texts of the host side, read from the app's i18n tables (src/i18n/share.ts, `share.host.*`),
// as one object per language: `s.title`. Placeholders are `{name}`.
import { getTranslation, type Locale } from '../../i18n';
import { shareEn, type ShareTextKey } from '../../i18n/share';
import type { EmojiStrings } from '../emoji/emojiData';
import type { ReactionStrings } from '../reactions/reactions';
import type { PauseNews, Reach, SharedTab, ShareErrorCode, ShareNotice } from './shareApi';

const PREFIX = 'share.host.';
type NameOf<K> = K extends `share.host.${infer Name}` ? Name : never;
export type ShareStringKey = NameOf<ShareTextKey>;
export type ShareStrings = Readonly<Record<ShareStringKey, string>>;

const names = Object.keys(shareEn)
  .filter((key) => key.startsWith(PREFIX))
  .map((key) => key.slice(PREFIX.length) as ShareStringKey);

const tables = new Map<string, ShareStrings>();

/** `language`: the app's setting. A text without a translation is English, like in the app itself. */
export function shareStrings(language: string): ShareStrings {
  let table = tables.get(language);
  if (!table) {
    table = Object.fromEntries(
      names.map((name) => [name, getTranslation(language as Locale, `${PREFIX}${name}`)]),
    ) as Record<ShareStringKey, string>;
    tables.set(language, table);
  }
  return table;
}

export const useShareStrings = shareStrings;

export const SHARE_STRINGS: Readonly<Record<'ko' | 'en', ShareStrings>> = { ko: shareStrings('ko'), en: shareStrings('en') };

/**
 * `errorX` for every code; a code without a text does not compile. `starting`: the reach that a
 * share was to start in, if it was not live.
 */
export function errorText(code: ShareErrorCode, s: ShareStrings, starting?: Reach): string {
  // The Rust side found out what the window also looks for.
  if (code === 'noAgent') return s.errorAgentGone;
  // Not this share is in the way, but one at the same address.
  if (code === 'reachMismatch' && starting === 'private') return s.errorAddressOtherWay;
  return s[`error${code[0].toUpperCase()}${code.slice(1)}` as `error${Capitalize<Exclude<ShareErrorCode, 'noAgent'>>}`];
}

export const fill = (template: string, values: Record<string, string | number>): string =>
  template.replace(/\{(\w+)\}/g, (whole, key: string) => (key in values ? String(values[key]) : whole));

/** The words of the emoji button and its panel (src/share/emoji). */
export const emojiStrings = (s: ShareStrings): EmojiStrings => ({
  title: s.emojiTitle,
  recent: s.emojiRecent,
  category: {
    smileys: s.emojiSmileys, people: s.emojiPeople, nature: s.emojiNature, food: s.emojiFood,
    activities: s.emojiActivities, objects: s.emojiObjects, symbols: s.emojiSymbols,
  },
});

/** The words of the reactions at a message (src/share/reactions). */
export const reactionStrings = (s: ShareStrings): ReactionStrings => ({
  react: (name) => fill(s.reactTo, { name }),
  choose: s.reactChoose,
  more: s.reactMore,
  full: { kinds: s.reactFullKinds, own: s.reactFullOwn },
  pills: s.reactPills,
  press: { add: s.reactAdd, take: s.reactTake },
  you: s.reactYou,
  andMore: (count) => fill(s.reactAndMore, { count }),
  copy: s.reactCopy,
  copied: s.reactCopied,
  copyFailed: s.reactCopyFailed,
});

/** Beside the state of a share that is not open to the internet. */
export const reachBadge = (reach: Reach, s: ShareStrings): string | null =>
  ({ tunnel: null, private: s.reachPrivate, local: s.localBadge })[reach];

/** Where a private share is open. Empty for the others. */
export const privateAddressText = ({ reach, privateAddress }: Pick<SharedTab, 'reach' | 'privateAddress'>, s: ShareStrings): string =>
  (reach === 'private' && privateAddress ? fill(s.addressPrivate, { address: privateAddress }) : '');

/** What a notice about a pause says below its title. */
export const pauseNewsText = (reason: PauseNews, s: ShareStrings): string =>
  ({ agentQuit: s.quitText, agentUnknown: s.unknownText, addressGone: s.addressGoneText })[reason];

/** The others are no news about a guest: they show as the state of the share. */
export type GuestNotice = Extract<ShareNotice, { guest: unknown }>;

/** For texts that have no room for a mark beside the name: a self-chosen name says so itself. */
export const shownName = (name: string, common: boolean | undefined, s: ShareStrings): string =>
  (common ? `${name || s.guestFallback} (${s.chosenName})` : name || s.guestFallback);

export function noticeText({ kind, guest }: GuestNotice, s: ShareStrings): string {
  const name = shownName(guest.name, guest.common, s);
  switch (kind) {
    case 'connected': return fill(s.noticeConnected, { name });
    case 'disconnected': return fill(s.noticeDisconnected, { name });
    case 'replaced': return fill(s.noticeReplaced, { name });
  }
}
