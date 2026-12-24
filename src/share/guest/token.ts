// The invite token on the web page. It arrives after `#` in the link (browsers do not send that
// part to any server), leaves the address bar at once, and stays in this browser tab only so a
// refresh keeps working. Never put it in a query string and never log it.

export interface TokenStore {
  load(): string | null;
  save(token: string): void;
  clear(): void;
}

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{8,200}$/;
const HASH_PARAM = /[#&]token=([^&\s]*)/;

/** `/share/<id>` → id. */
export function shareIdFromPath(pathname: string): string | null {
  return /^\/share\/([A-Za-z0-9_-]{1,64})\/?$/.exec(pathname)?.[1] ?? null;
}

/** A token as typed or pasted: the token alone, or the whole `link#token=…` line. */
export function parseTokenInput(input: string): string | null {
  const raw = HASH_PARAM.exec(input)?.[1] ?? input.trim();
  let token = raw;
  try {
    token = decodeURIComponent(raw);
  } catch {
    // Not percent-encoded: judged as it is.
  }
  return TOKEN_SHAPE.test(token) ? token : null;
}

/** The token in the address bar, removed from it (and from this history entry) right away. */
export function takeTokenFromAddress(
  location: Pick<Location, 'hash' | 'pathname' | 'search'>,
  history: Pick<History, 'replaceState'>,
): string | null {
  const { hash } = location;
  if (!HASH_PARAM.test(hash)) return null;
  history.replaceState(null, '', location.pathname + location.search);
  return parseTokenInput(hash);
}

/** Kept per share, so two shares open in one browser tab do not mix. */
export function sessionTokenStore(shareId: string, getStorage: () => Storage = () => window.sessionStorage): TokenStore {
  const key = `bbarit-share-token:${shareId}`;
  // Storage can be blocked by the browser: then a refresh asks for the token again.
  const attempt = <T,>(use: (storage: Storage) => T): T | null => {
    try {
      return use(getStorage());
    } catch {
      return null;
    }
  };
  return {
    load: () => attempt(storage => storage.getItem(key)),
    save: token => { attempt(storage => storage.setItem(key, token)); },
    clear: () => { attempt(storage => storage.removeItem(key)); },
  };
}
