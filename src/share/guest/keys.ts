// Keys of the guest view. They only change how the guest sees it: nothing is ever sent.

export type GuestKey = 'history' | 'larger' | 'smaller' | 'auto' | 'fullscreen' | 'settings';

/** With a Korean keyboard on, the letter keys give the Korean letter in the same place. */
const KEYS: Record<string, GuestKey> = {
  h: 'history', ㅗ: 'history',
  '+': 'larger', '=': 'larger', '-': 'smaller', '0': 'auto',
  f: 'fullscreen', ㄹ: 'fullscreen',
  '?': 'settings',
};

/** Somebody is typing there. xterm's own field is read-only: a click on the terminal focuses it. The
 *  boxes of this page can become read-only in the middle of a word, which must not turn into keys. */
function isField(target: EventTarget | null): boolean {
  if (target instanceof HTMLInputElement) return true;
  if (target instanceof HTMLTextAreaElement) return !target.readOnly || !!target.closest('.share-composer');
  return target instanceof HTMLElement && target.isContentEditable;
}

/** What this key does in the view `root`; null = leave it alone. In the app the view is only a part
 *  of the page, so keys pressed in another part are not for it. */
export function guestKey(event: KeyboardEvent, root: HTMLElement | null): GuestKey | null {
  // Ctrl or Cmd with + and - is the browser's own zoom.
  if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing || event.defaultPrevented) return null;
  const { target } = event;
  if (isField(target)) return null;
  if (target instanceof Node && target !== document.body && target !== document.documentElement && target !== document && !root?.contains(target)) return null;
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  return Object.hasOwn(KEYS, key) ? KEYS[key] : null;
}
