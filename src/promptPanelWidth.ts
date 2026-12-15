// Width of the right prompt panel (resizable by dragging its left edge).
// Pure helpers so the clamp rules are unit-tested; PromptLibraryPanel owns the state.

export const PROMPT_PANEL_DEFAULT_WIDTH = 300;
export const PROMPT_PANEL_MIN_WIDTH = 240;
export const PROMPT_PANEL_MAX_WIDTH = 720;
/** Share of the window the panel may take at most. */
export const PROMPT_PANEL_MAX_VIEWPORT_RATIO = 0.6;
export const KV_KEY_PROMPT_PANEL_WIDTH = 'octo-prompt-panel-width';

/**
 * Clamp a panel width to [240, 720] px and to 60% of the window width.
 * The minimum wins when 60% of the window is smaller than it. A non-finite
 * width falls back to the default; a missing/broken window width is ignored.
 */
export function clampPromptPanelWidth(width: number, viewportWidth?: number): number {
  const base = Number.isFinite(width) ? width : PROMPT_PANEL_DEFAULT_WIDTH;
  let max = PROMPT_PANEL_MAX_WIDTH;
  if (typeof viewportWidth === 'number' && Number.isFinite(viewportWidth) && viewportWidth > 0) {
    max = Math.min(max, Math.floor(viewportWidth * PROMPT_PANEL_MAX_VIEWPORT_RATIO));
  }
  return Math.max(PROMPT_PANEL_MIN_WIDTH, Math.min(max, Math.round(base)));
}

/**
 * Restore a saved width string to the absolute limits (240-720 px); nothing
 * saved or garbage -> default. The 60% window cap is not applied here: it is
 * display-only (CSS max-width: 60vw) and used while dragging, so opening the
 * app once in a small window never overwrites the saved width.
 */
export function parsePromptPanelWidth(raw: string | null | undefined): number {
  const text = typeof raw === 'string' ? raw.trim() : '';
  const n = text ? Number(text) : Number.NaN;
  return clampPromptPanelWidth(Number.isFinite(n) ? n : PROMPT_PANEL_DEFAULT_WIDTH);
}

/**
 * Width while dragging the left-edge handle. The panel sits at the right of
 * the window, so moving the pointer left (smaller clientX) widens it.
 */
export function promptPanelDragWidth(
  startWidth: number,
  startX: number,
  clientX: number,
  viewportWidth?: number,
): number {
  return clampPromptPanelWidth(startWidth + (startX - clientX), viewportWidth);
}
