import { describe, expect, it } from 'vitest';
import {
  KV_KEY_PROMPT_PANEL_WIDTH,
  PROMPT_PANEL_DEFAULT_WIDTH,
  PROMPT_PANEL_MAX_WIDTH,
  PROMPT_PANEL_MIN_WIDTH,
  clampPromptPanelWidth,
  parsePromptPanelWidth,
  promptPanelDragWidth,
} from './promptPanelWidth';

const WIDE = 4000; // 60% = 2400, so only the absolute max applies

describe('prompt panel width', () => {
  it('uses 300 px / 240 px / 720 px and its own KV key', () => {
    expect(PROMPT_PANEL_DEFAULT_WIDTH).toBe(300);
    expect(PROMPT_PANEL_MIN_WIDTH).toBe(240);
    expect(PROMPT_PANEL_MAX_WIDTH).toBe(720);
    expect(KV_KEY_PROMPT_PANEL_WIDTH).toBe('octo-prompt-panel-width');
  });

  it('keeps widths inside the range and rounds them', () => {
    expect(clampPromptPanelWidth(400, WIDE)).toBe(400);
    expect(clampPromptPanelWidth(400.6, WIDE)).toBe(401);
  });

  it('clamps to the minimum and the absolute maximum', () => {
    expect(clampPromptPanelWidth(100, WIDE)).toBe(240);
    expect(clampPromptPanelWidth(5000, WIDE)).toBe(720);
  });

  it('caps at 60% of the window width', () => {
    expect(clampPromptPanelWidth(700, 1000)).toBe(600);
    expect(clampPromptPanelWidth(700, 1001)).toBe(600); // floor(600.6)
  });

  it('lets the minimum win when 60% of the window is smaller than it', () => {
    expect(clampPromptPanelWidth(500, 300)).toBe(240);
  });

  it('ignores a missing or broken window width', () => {
    expect(clampPromptPanelWidth(700)).toBe(700);
    expect(clampPromptPanelWidth(700, 0)).toBe(700);
    expect(clampPromptPanelWidth(700, Number.NaN)).toBe(700);
  });

  it('falls back to the default for a non-finite width', () => {
    expect(clampPromptPanelWidth(Number.NaN, WIDE)).toBe(300);
    expect(clampPromptPanelWidth(Number.POSITIVE_INFINITY, WIDE)).toBe(300);
  });

  it('parses saved values and falls back to the default on garbage', () => {
    expect(parsePromptPanelWidth('420')).toBe(420);
    expect(parsePromptPanelWidth(' 420 ')).toBe(420);
    expect(parsePromptPanelWidth('9999')).toBe(720);
    expect(parsePromptPanelWidth('10')).toBe(240);
    expect(parsePromptPanelWidth(null)).toBe(300);
    expect(parsePromptPanelWidth(undefined)).toBe(300);
    expect(parsePromptPanelWidth('')).toBe(300);
    expect(parsePromptPanelWidth('wide')).toBe(300);
    expect(parsePromptPanelWidth('NaN')).toBe(300);
  });

  it('does not apply the window cap when restoring (a small window never shrinks the saved width)', () => {
    expect(parsePromptPanelWidth('700')).toBe(700);
  });

  it('widens when dragged left and narrows when dragged right (panel sits at the right edge)', () => {
    expect(promptPanelDragWidth(300, 1000, 900, WIDE)).toBe(400);
    expect(promptPanelDragWidth(300, 1000, 1040, WIDE)).toBe(260);
    expect(promptPanelDragWidth(300, 1000, 1200, WIDE)).toBe(240);
    expect(promptPanelDragWidth(300, 1000, 0, 1000)).toBe(600);
  });
});
