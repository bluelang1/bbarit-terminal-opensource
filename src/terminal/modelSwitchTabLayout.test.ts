// Tab layout guard for the model-switch icon (docs/MODEL_LIMIT_FALLBACK.md). An inactive Claude tab
// must show "Claude 12" fully next to the switched icon: the hidden capture/pop-out buttons (and the
// icon in its quiet states) leave the layout there. Claude tabs are 252 px wide in every state
// (hover and active reveal buttons without growing); other tabs keep the 190 px cap.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(path.resolve(__dirname, '../App.css'), 'utf8');
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Value of `prop` (px) in the LAST rule whose selector list is exactly `selector`. */
function lastPx(selector: string, prop: string): number {
  let value: number | null = null;
  for (const m of css.matchAll(new RegExp(`(?:^|\\n)${esc(selector)}\\s*\\{([^}]*)\\}`, 'g'))) {
    const v = new RegExp(`(?:^|[;\\s])${prop}:\\s*(-?\\d+)px`).exec(m[1]);
    if (v) value = Number(v[1]);
  }
  if (value === null) throw new Error(`${selector} { ${prop} } not found`);
  return value;
}

describe('Claude tab layout with the model-switch icon', () => {
  it('should_keep_the_190px_cap_and_a_fixed_claude_tab_width', () => {
    expect(lastPx('.terminal-tab', 'max-width')).toBe(190);
    expect(lastPx('.terminal-tab.has-model-switch', 'width')).toBe(252);
    expect(lastPx('.terminal-tab.has-model-switch', 'max-width')).toBe(252);
    // The shield of automatic approval gets its room on top of the cap.
    expect(lastPx('.terminal-tab:has(.tab-auto-approve)', 'max-width')).toBe(212);
  });

  it('should_take_hidden_buttons_out_of_the_layout_on_inactive_claude_tabs', () => {
    expect(css).toMatch(/\.terminal-tab\.has-model-switch:not\(:hover\):not\(\.active\) \.terminal-telegram-badge:not\(\.is-switched\):not\(\.is-unconfirmed\)\s*\{\s*display:\s*none !important;/);
    // Non-Claude tabs keep the opacity rule.
    expect(css).toMatch(/\.terminal-tab \.terminal-telegram-badge \{[^}]*opacity: 0;/);
  });

  it('should_leave_room_for_claude_12_on_an_inactive_switched_tab', () => {
    const tab = 252;
    const shield = lastPx('.tab-auto-approve', 'min-width');
    const padding = 8 + 6; // .terminal-tab padding: 0 6px 0 8px
    const close = lastPx('.terminal-tab .tab-close', 'width');
    const gap = lastPx('.terminal-tab-label', 'gap');
    const dot = lastPx('.terminal-tab .pty-status-dot', 'width');
    const cliIcon = 14;
    const icon = lastPx('.terminal-tab .terminal-telegram-badge', 'width') + lastPx('.terminal-tab .terminal-telegram-badge', 'margin-left');
    const name = tab - padding - close - dot - cliIcon - shield - icon - 4 * gap;
    expect(name).toBe(138);
    // Hovered or active: two more buttons (capture, pop-out) appear and the name gives them room.
    const button = lastPx('.terminal-tab .terminal-telegram-badge', 'width')
      + lastPx('.terminal-tab .terminal-telegram-badge', 'margin-left')
      + gap;
    expect(button).toBe(27);
    expect(name - 2 * button).toBeGreaterThanOrEqual(70); // "Claude 12" at 12-13 px bold is about 65 px
  });

  it('should_never_change_a_claude_tab_width_on_hover_or_when_active', () => {
    // A tab that grows under the pointer pushes every tab after it to the right.
    for (const m of css.matchAll(/([^{}]*\.terminal-tab[^{}]*(?::hover|\.active)[^{}]*)\{([^}]*)\}/g)) {
      const selector = m[1].split(',').filter((s) => /\.terminal-tab(?![-\w])[^ ]*(:hover|\.active)[^ ]*\s*$/.test(s.trim()));
      if (selector.length === 0) continue;
      expect(m[2], selector.join(',').trim()).not.toMatch(/(^|[;\s])(max-|min-)?width\s*:/);
    }
  });

  it('should_keep_the_switched_icon_visible_on_inactive_tabs', () => {
    expect(css).toMatch(/\.terminal-tab \.terminal-model-switch\.is-switched,\s*\.terminal-tab \.terminal-model-switch\.is-unconfirmed\s*\{\s*opacity:\s*0\.9;/);
  });
});
