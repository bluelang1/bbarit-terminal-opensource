import { useCallback, useEffect, useRef, useState } from 'react';
import { isHintModeActive } from '../hints/hintModeFlag';
import type { LinkMenuTarget } from './linkMenu';

export interface TerminalMenuState {
  x: number;
  y: number;
  /** The URL or existing path that was under the pointer, if any (adds its items on top). */
  link: LinkMenuTarget | null;
}

/**
 * State of a terminal's right-click menu. Hidden tabs stay mounted, so the menu, an
 * answer it still waits for and its Escape listener all end when the tab is left.
 */
export function useTerminalMenu(isActive: boolean) {
  const [menu, setMenu] = useState<TerminalMenuState | null>(null);
  const request = useRef(0);

  const cancelPending = useCallback(() => { request.current += 1; }, []);

  const closeMenu = useCallback(() => {
    cancelPending();
    setMenu(null);
  }, [cancelPending]);

  /** Show the menu, or show it once `link` is known unless something else happened first. */
  const openMenu = useCallback((at: { x: number; y: number }, link: LinkMenuTarget | null | Promise<LinkMenuTarget | null>) => {
    const ticket = ++request.current;
    if (!(link instanceof Promise)) {
      setMenu({ ...at, link });
      return;
    }
    setMenu(null);
    void link.then((found) => {
      if (ticket === request.current) setMenu({ ...at, link: found });
    });
  }, []);

  useEffect(() => {
    if (!isActive) closeMenu();
  }, [isActive, closeMenu]);

  // A press elsewhere cancels a menu that is still waiting for its answer.
  useEffect(() => {
    document.addEventListener('mousedown', cancelPending, true);
    return () => {
      cancelPending();
      document.removeEventListener('mousedown', cancelPending, true);
    };
  }, [cancelPending]);

  // Escape closes the link menu and is not passed on to the program in the terminal.
  const ownsEscape = isActive && !!menu?.link;
  useEffect(() => {
    if (!ownsEscape) return;
    const onKey = (e: KeyboardEvent) => {
      if (isHintModeActive()) return; // hint mode owns the keyboard (src/hints)
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      closeMenu();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [ownsEscape, closeMenu]);

  return { menu, ownsEscape, openMenu, closeMenu };
}
