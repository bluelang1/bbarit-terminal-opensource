// Entry of the web page at /share/<id> (share.html, built by vite.share.config.ts).

import { createRoot } from 'react-dom/client';
import './page.css';
import { storedGuestIdentity } from './guestIdentity';
import { GuestShareView } from './GuestShareView';
import { DEFAULT_STYLE, loadPrefs } from './layout';
import { GUEST_STRINGS, guestLanguage } from './strings';
import { applyPageTheme, WEB_GUEST_THEME } from './theme';
import { sessionTokenStore, shareIdFromPath, takeTokenFromAddress } from './token';
import { createWsTransport, shareSocketUrl } from './wsTransport';

// First, before anything can fail: the token must not stay in the address bar.
const linkToken = takeTokenFromAddress(window.location, window.history);

const language = guestLanguage(navigator.language);
const strings = GUEST_STRINGS[language];
document.documentElement.lang = language;
document.title = strings.loadingTitle;
document.documentElement.dataset.style = loadPrefs().style ?? DEFAULT_STYLE; // also for a bad link, which has no view

const root = createRoot(document.getElementById('root')!);
const shareId = shareIdFromPath(window.location.pathname);

if (!shareId) {
  root.render(<p className="share-bad-link">{strings.badLink}</p>);
} else {
  const tokens = sessionTokenStore(shareId);
  const identity = storedGuestIdentity(shareId);
  const transport = createWsTransport({ url: shareSocketUrl(window.location, shareId), tokens, identity });
  if (linkToken) transport.submitToken(linkToken);
  // Opening a link to the same share in this tab only changes the part after `#`: no reload.
  window.addEventListener('hashchange', () => {
    const token = takeTokenFromAddress(window.location, window.history);
    if (token) transport.submitToken(token);
  });
  root.render(<GuestShareView transport={transport} strings={strings} theme={WEB_GUEST_THEME} onColorTheme={applyPageTheme} />);
}
