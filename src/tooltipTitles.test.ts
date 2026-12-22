// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { parkAncestorTitles, restoreParkedTitles } from './tooltipTitles';

afterEach(() => {
  document.body.innerHTML = '';
});

function tabWithButton() {
  document.body.innerHTML = `
    <div id="bar" title="Tabs">
      <div id="tab" title="Claude 1">
        <span id="name">Claude 1</span>
        <button id="btn" title="Capture"></button>
      </div>
      <div id="other" title="Shell 1"></div>
    </div>`;
  return {
    bar: document.getElementById('bar')!,
    tab: document.getElementById('tab')!,
    btn: document.getElementById('btn')!,
    other: document.getElementById('other')!,
  };
}

describe('tooltip titles of nested elements', () => {
  it('should_take_every_ancestor_title_away_while_a_button_in_a_tab_is_hovered', () => {
    const { bar, tab, btn, other } = tabWithButton();
    expect(parkAncestorTitles(btn)).toBe(2);
    // Nothing above the button is left for the browser's own tooltip to fall back to.
    expect(tab.hasAttribute('title')).toBe(false);
    expect(bar.hasAttribute('title')).toBe(false);
    expect(btn.closest('[title]')).toBe(btn);
    // The button itself and unrelated tabs are untouched.
    expect(btn.getAttribute('title')).toBe('Capture');
    expect(other.getAttribute('title')).toBe('Shell 1');
  });

  it('should_put_the_titles_back_when_the_pointer_leaves', () => {
    const { bar, tab, btn } = tabWithButton();
    parkAncestorTitles(btn);
    expect(restoreParkedTitles()).toBe(2);
    expect(tab.getAttribute('title')).toBe('Claude 1');
    expect(bar.getAttribute('title')).toBe('Tabs');
    expect(document.querySelector('[data-tooltip-parked]')).toBeNull();
  });

  it('should_keep_a_title_that_was_set_again_while_parked', () => {
    const { tab, btn } = tabWithButton();
    parkAncestorTitles(btn);
    tab.setAttribute('title', 'Claude 1 (renamed)');
    restoreParkedTitles();
    expect(tab.getAttribute('title')).toBe('Claude 1 (renamed)');
  });

  it('should_do_nothing_for_an_element_with_no_titled_ancestor', () => {
    document.body.innerHTML = '<button id="solo" title="Solo"></button>';
    expect(parkAncestorTitles(document.getElementById('solo')!)).toBe(0);
    expect(restoreParkedTitles()).toBe(0);
  });
});
