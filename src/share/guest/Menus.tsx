// The two menus of the bar: text size and settings.

import { useEffect, useRef, type ReactNode } from 'react';
import { canStayAwake } from './browser';
import { FONT_PRESETS, type Zoom } from './fit';
import {
  STYLE_CHOICES, TERMINAL_CHOICES, THEME_CHOICES, type GuestLayout, type StyleChoice, type TerminalChoice, type ThemeChoice,
} from './layout';
import type { GuestStrings } from './strings';

/** Stays inside the bar in the page, so that Tab goes from the button into it. */
export function Menu({ label, id, onClose, children }: { label: string; id: string; onClose(refocus: boolean): void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const menu = ref.current;
    (menu?.querySelector<HTMLElement>('[aria-pressed="true"]') ?? menu?.querySelector('button'))?.focus({ preventScroll: true });
    // The button that opened it closes it by itself.
    const outside = (event: Event) => {
      if (!menu?.parentElement?.contains(event.target as Node)) closeRef.current(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation(); // the sheet under it stays open
      closeRef.current(true);
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, []);
  return <div className="share-menu" id={id} ref={ref} role="group" aria-label={label}>{children}</div>;
}

export function FontMenu({ zoom, strings, onZoom }: { zoom: Zoom; strings: GuestStrings; onZoom(next: Zoom): void }) {
  const choice = (name: string, value: Zoom, detail: string) => (
    <button type="button" aria-pressed={zoom === value} onClick={() => onZoom(value)}>
      <span>{name}</span> <span className="share-detail">{detail}</span>
    </button>
  );
  return (
    <>
      <p className="share-menu-title">{strings.fontSize}</p>
      {choice(strings.fontSmall, FONT_PRESETS.small, `${FONT_PRESETS.small} px`)}
      {choice(strings.fontNormal, FONT_PRESETS.normal, `${FONT_PRESETS.normal} px`)}
      {choice(strings.fontLarge, FONT_PRESETS.large, `${FONT_PRESETS.large} px`)}
      <hr />
      {choice(strings.fontAuto, 'auto', strings.fontAutoHint)}
      {choice(strings.fontWhole, 'whole', strings.fontWholeHint)}
    </>
  );
}

export interface SettingsMenuProps {
  strings: GuestStrings;
  layout: GuestLayout;
  theme: ThemeChoice;
  onTheme(next: ThemeChoice): void;
  style: StyleChoice;
  onStyle(next: StyleChoice): void;
  terminal: TerminalChoice;
  onTerminal(next: TerminalChoice): void;
  awake: boolean;
  onAwake(next: boolean): void;
  fullscreen: { available: boolean; on: boolean; toggle: () => void };
}

export function SettingsMenu({
  strings, layout, theme, onTheme, style, onStyle, terminal, onTerminal, awake, onAwake, fullscreen,
}: SettingsMenuProps) {
  const themeNames: Record<ThemeChoice, string> = { system: strings.themeSystem, light: strings.themeLight, dark: strings.themeDark };
  const styleNames: Record<StyleChoice, string> = { calm: strings.styleCalm, comic: strings.styleComic };
  const terminalNames: Record<TerminalChoice, string> = {
    match: strings.terminalMatch, dark: strings.terminalDark, light: strings.terminalLight,
  };
  return (
    <>
      <p className="share-menu-title">{strings.theme}</p>
      <div className="share-choices" role="group" aria-label={strings.theme}>
        {THEME_CHOICES.map(name => (
          <button type="button" key={name} aria-pressed={theme === name} onClick={() => onTheme(name)}>{themeNames[name]}</button>
        ))}
      </div>
      <p className="share-menu-title">{strings.style}</p>
      <div className="share-choices" role="group" aria-label={strings.style}>
        {STYLE_CHOICES.map(name => (
          <button type="button" key={name} aria-pressed={style === name} onClick={() => onStyle(name)}>{styleNames[name]}</button>
        ))}
      </div>
      <p className="share-menu-title">{strings.terminalColors}</p>
      <div className="share-choices" role="group" aria-label={strings.terminalColors}>
        {TERMINAL_CHOICES.map(name => (
          <button type="button" key={name} aria-pressed={terminal === name} onClick={() => onTerminal(name)}>{terminalNames[name]}</button>
        ))}
      </div>
      {/* On a large screen it has its own button in the bar. */}
      {layout !== 'wide' && fullscreen.available && (
        <button type="button" onClick={fullscreen.toggle}>{fullscreen.on ? strings.fullscreenOff : strings.fullscreen}</button>
      )}
      {canStayAwake() && (
        <button type="button" aria-pressed={awake} onClick={() => onAwake(!awake)}>
          {/* aria-pressed says it already. */}
          <span>{strings.awake}</span> <span className="share-detail" aria-hidden="true">{awake ? strings.on : strings.off}</span>
        </button>
      )}
      {layout === 'wide' && (
        <>
          <p className="share-menu-title">{strings.keys}</p>
          <dl className="share-keys">
            {strings.keyList.map(([key, what]) => <div key={key}><dt><kbd>{key}</kbd></dt><dd>{what}</dd></div>)}
          </dl>
        </>
      )}
    </>
  );
}
