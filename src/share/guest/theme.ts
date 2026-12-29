import type { GuestTerminalLook } from './guestTerminal';
import type { StyleChoice } from './layout';

/** Look of the web page: the app's default terminal colours, and fonts the guest may have. */
export const WEB_GUEST_THEME: GuestTerminalLook = {
  fontFamily: '"SF Mono", Menlo, Monaco, Consolas, "D2Coding", "NanumGothicCoding", "Noto Sans Mono CJK KR", monospace',
  fontSize: 14,
  colors: {
    background: '#1e1e2e', foreground: '#cdd6f4', cursor: '#cdd6f4', cursorAccent: '#1e1e2e',
    selectionBackground: '#585b7080',
    black: '#45475a', red: '#f38ba8', green: '#a6e3a1', yellow: '#f9e2af',
    blue: '#89b4fa', magenta: '#f5c2e7', cyan: '#94e2d5', white: '#bac2de',
    brightBlack: '#585b70', brightRed: '#f38ba8', brightGreen: '#a6e3a1', brightYellow: '#f9e2af',
    brightBlue: '#89b4fa', brightMagenta: '#f5c2e7', brightCyan: '#94e2d5', brightWhite: '#ffffff',
  },
};

/** Background of the page around the view: `--share-paper` in calm.css and guest.css, and page.css. */
const PAGE_COLORS: Record<StyleChoice, Record<'light' | 'dark', string>> = {
  calm: { light: '#eff1f5', dark: '#1e1e2e' },
  comic: { light: '#fff6dc', dark: '#15131a' },
};

/** Only for the web page: what the browser draws itself (bars, scroll bars, the edge of the page). */
export function applyPageTheme(theme: 'light' | 'dark', style: StyleChoice): void {
  const color = PAGE_COLORS[style][theme];
  document.documentElement.dataset.style = style; // for page.css
  document.documentElement.style.colorScheme = theme;
  document.documentElement.style.background = color;
  document.querySelector('meta[name="color-scheme"]')?.setAttribute('content', theme);
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', color);
}
