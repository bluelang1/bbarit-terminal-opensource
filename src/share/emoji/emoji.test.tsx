import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanChat } from '../emojiText';
import { GUEST_STRINGS } from '../guest/strings';
import { emojiStrings, SHARE_STRINGS } from '../host/strings';
import { textLength } from '../protocol';
import { EmojiButton } from './EmojiButton';
import { CATEGORIES, EMOJI } from './emojiData';
import { EmojiPicker } from './EmojiPicker';
import { insertAtCaret } from './insertAtCaret';
import { RECENT_MAX } from './recentEmoji';

const strings = GUEST_STRINGS.en.emoji;
const KEY = 'test-recent';
const all = CATEGORIES.flatMap(category => EMOJI[category]);
const stored = () => JSON.parse(localStorage.getItem(KEY) ?? 'null');

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('the emoji', () => {
  it('are about 300, each one once', () => {
    expect(all.length).toBeGreaterThan(280);
    expect(new Set(all).size).toBe(all.length);
  });

  it('are whole, and stay so in a message', () => {
    // Of all emoji in Unicode, with the mark where it is needed. v: not in the types of our target.
    const whole = new RegExp('^\\p{RGI_Emoji}$', 'v' as string);
    expect(all.filter(emoji => !whole.test(emoji))).toEqual([]);
    expect(all.filter(emoji => cleanChat(emoji) !== emoji)).toEqual([]);
    expect(cleanChat(all.join(''))).toBe(all.join(''));
    expect(all.filter(emoji => /[\u{1f1e6}-\u{1f1ff}]/u.test(emoji))).toEqual([]);
  });

  it('have names for their tabs on both sides', () => {
    expect(emojiStrings(SHARE_STRINGS.ko)).toEqual(GUEST_STRINGS.ko.emoji);
    expect(emojiStrings(SHARE_STRINGS.en)).toEqual(GUEST_STRINGS.en.emoji);
  });
});

describe('insertAtCaret', () => {
  it('puts it where the caret is, or in place of what is selected', () => {
    expect(insertAtCaret('ab', 1, 1, '😀', 10)).toEqual({ text: 'a😀b', caret: 3 });
    expect(insertAtCaret('abcd', 1, 3, '❤️', 10)).toEqual({ text: 'a❤️d', caret: 3 });
    expect(insertAtCaret('', 0, 0, '👨‍👩‍👧', 5)).toEqual({ text: '👨‍👩‍👧', caret: 8 });
  });

  it('counts like the composer, and does not cut an emoji', () => {
    expect(textLength('👨‍👩‍👧')).toBe(5);
    expect(insertAtCaret('😀😀', 4, 4, '😀', 3)?.text).toBe('😀😀😀');
    expect(insertAtCaret('😀😀😀', 6, 6, '😀', 3)).toBeNull();
    expect(insertAtCaret('', 0, 0, '👨‍👩‍👧', 4)).toBeNull();
    expect(insertAtCaret('abc', 0, 3, '😀', 1)?.text).toBe('😀');
  });

  it('leaves a letter alone that is being put together', () => {
    expect(insertAtCaret('하', 1, 1, '😀', 10, true)).toBeNull();
  });
});

const tab = (name: string) => screen.getByRole('tab', { name });
const item = (emoji: string) => screen.getByRole('button', { name: new RegExp(`^${emoji} `, 'u') });
const shown = () => [...screen.getByRole('tabpanel').children].map(button => button.textContent);
const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key });
const focused = () => document.activeElement?.textContent;

function open(recentKey: string | undefined = KEY) {
  const onPick = vi.fn();
  const onClose = vi.fn();
  const view = render(<EmojiPicker strings={strings} recentKey={recentKey} onPick={onPick} onClose={onClose} />);
  return { onPick, onClose, ...view };
}

describe('EmojiPicker', () => {
  it('opens with the smileys, takes the focus, and has no tab for recent ones yet', () => {
    open();
    expect(screen.getAllByRole('tab').map(t => t.getAttribute('aria-label'))).toEqual(CATEGORIES.map(name => strings.category[name]));
    expect(tab(strings.category.smileys).getAttribute('aria-selected')).toBe('true');
    expect(shown()).toEqual(EMOJI.smileys);
    expect(document.activeElement).toBe(item('😀'));
    expect(item('😀').getAttribute('aria-label')).toBe(`😀 ${strings.category.smileys}`);
  });

  it('switches tabs with a press and with the arrow keys', () => {
    open();
    fireEvent.click(tab(strings.category.food));
    expect(shown()).toEqual(EMOJI.food);
    tab(strings.category.food).focus();
    press('ArrowRight');
    expect(document.activeElement).toBe(tab(strings.category.activities));
    expect(shown()).toEqual(EMOJI.activities);
    press('End');
    expect(shown()).toEqual(EMOJI.symbols);
    press('ArrowRight');
    expect(shown()).toEqual(EMOJI.smileys);
    press('ArrowLeft');
    expect(document.activeElement).toBe(tab(strings.category.symbols));
    expect(screen.getAllByRole('tab').filter(t => t.tabIndex === 0)).toEqual([tab(strings.category.symbols)]);
  });

  it('gives what is picked and stays open', () => {
    const { onPick, onClose } = open();
    fireEvent.click(item('😂'));
    fireEvent.click(item('😎'));
    expect(onPick.mock.calls).toEqual([['😂'], ['😎']]);
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(item('😎'));
  });

  it('closes on Escape, which nobody else hears, and on a press outside', () => {
    const onKey = vi.fn();
    const onClose = vi.fn();
    render(<div onKeyDown={onKey}><EmojiPicker strings={strings} onPick={() => {}} onClose={onClose} /></div>);
    fireEvent.pointerDown(item('😂'));
    expect(onClose).not.toHaveBeenCalled();
    press('Escape');
    fireEvent.pointerDown(document.body);
    expect(onClose.mock.calls).toEqual([['escape'], ['outside', expect.any(Event)]]);
    expect(onKey).not.toHaveBeenCalled();
  });

  it('moves in the grid with the arrow keys', () => {
    open();
    const { smileys } = EMOJI;
    press('ArrowRight');
    expect(focused()).toBe(smileys[1]);
    press('ArrowDown');
    expect(focused()).toBe(smileys[9]);
    press('ArrowLeft');
    press('ArrowUp');
    expect(focused()).toBe(smileys[0]);
    press('ArrowUp');
    press('ArrowLeft');
    expect(focused()).toBe(smileys[0]);
    press('End');
    press('ArrowDown');
    press('ArrowRight');
    expect(focused()).toBe(smileys.at(-1));
    // From above the gap at the end of the last row.
    expect(smileys.length % 8).toBeGreaterThan(0);
    press('ArrowUp');
    press('ArrowRight');
    expect(focused()).toBe(smileys.at(-8));
    press('ArrowDown');
    expect(focused()).toBe(smileys.at(-1));
    press('Home');
    expect(focused()).toBe(smileys[0]);
    expect([...screen.getByRole('tabpanel').children].filter(b => (b as HTMLElement).tabIndex === 0).map(b => b.textContent)).toEqual([smileys[0]]);
  });

  it('keeps the last 24, newest first, and does not move them while it shows them', () => {
    const first = open();
    for (const emoji of EMOJI.smileys.slice(0, 30)) fireEvent.click(item(emoji));
    const newest = EMOJI.smileys.slice(0, 30).reverse().slice(0, RECENT_MAX);
    expect(stored()).toEqual(newest);
    fireEvent.click(tab(strings.recent));
    expect(shown()).toEqual(newest);
    first.unmount();

    open();
    expect(tab(strings.recent).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(item(newest[5]));
    expect(shown()).toEqual(newest);
    expect(stored()).toEqual([newest[5], ...newest.filter(emoji => emoji !== newest[5])]);
  });

  it.each(['not JSON', '{"a":1}', '["<b>",7,null,"a\\u202e"]'])('shows nothing of a store it does not know: %s', text => {
    localStorage.setItem(KEY, text);
    open();
    expect(screen.queryByRole('tab', { name: strings.recent })).toBeNull();
  });

  it('works when storage is blocked', () => {
    const blocked = () => { throw new DOMException('blocked', 'SecurityError'); };
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(blocked);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(blocked);
    const { onPick } = open();
    fireEvent.click(item('😂'));
    expect(onPick).toHaveBeenCalledWith('😂');
    fireEvent.click(tab(strings.recent));
    expect(shown()).toEqual(['😂']);
  });
});

function Field({ start = '', max = 20, disabled = false }: { start?: string; max?: number; disabled?: boolean }) {
  const [text, setText] = useState(start);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  return (
    <div className="share-emoji-place">
      <textarea ref={fieldRef} value={text} onChange={event => setText(event.target.value)} />
      <EmojiButton strings={strings} value={text} max={max} onText={setText} fieldRef={fieldRef} disabled={disabled} recentKey={KEY} />
      <button type="button">Send</button>
    </div>
  );
}

/** A press as a browser does it: what is pressed gets the focus if it can have it. */
async function pressOn(target: HTMLElement, { pointerType = 'mouse', keepsFocus = false } = {}) {
  const event = (type: string) => Object.assign(new Event(type, { bubbles: true }), { pointerType });
  fireEvent(target, event('pointerdown'));
  if (!keepsFocus) target.focus();
  fireEvent(target, event('pointerup'));
  await act(async () => { await new Promise(resolve => { setTimeout(resolve); }); });
}

describe('EmojiButton', () => {
  const toggle = () => screen.getByRole('button', { name: strings.title });
  const field = () => screen.getByRole('textbox') as HTMLTextAreaElement;
  const isOpen = () => screen.queryByRole('dialog') !== null;

  it('puts several at the caret, and gives the focus back behind them', () => {
    render(<Field start="ab" />);
    field().focus();
    field().setSelectionRange(1, 1);
    fireEvent.click(toggle());
    expect([isOpen(), toggle().getAttribute('aria-expanded')]).toEqual([true, 'true']);
    fireEvent.click(item('😂'));
    fireEvent.click(item('😎'));
    expect(field().value).toBe('a😂😎b');
    press('Escape');
    expect(isOpen()).toBe(false);
    expect(document.activeElement).toBe(field());
    expect([field().selectionStart, field().selectionEnd]).toEqual([5, 5]);
    // The caret was moved without a change of the text.
    field().setSelectionRange(0, 0);
    fireEvent.click(toggle());
    fireEvent.click(item('😎'));
    expect(field().value).toBe('😎a😂😎b');
  });

  it('closes with the button itself', () => {
    render(<Field />);
    fireEvent.click(toggle());
    fireEvent.pointerDown(toggle());
    expect(isOpen()).toBe(true);
    fireEvent.click(toggle());
    expect([isOpen(), document.activeElement === field()]).toEqual([false, true]);
  });

  describe('after a press elsewhere', () => {
    const show = () => {
      render(<><Field start="ab" /><p>words</p><select aria-label="other" /><button type="button">Elsewhere</button></>);
      field().focus();
      field().setSelectionRange(1, 1);
      fireEvent.click(toggle());
      fireEvent.click(item('😂'));
    };

    it('leaves the focus with what was pressed', async () => {
      show();
      const other = screen.getByLabelText('other');
      await pressOn(other);
      expect([isOpen(), document.activeElement === other]).toEqual([false, true]);
    });

    it('gives it back to the field, behind the emoji, when nothing took it', async () => {
      show();
      await pressOn(screen.getByText('words'));
      expect([isOpen(), document.activeElement === field(), field().selectionStart]).toEqual([false, true, 3]);
      // The button that sends leaves the focus where it is; Safari does so with every button.
      fireEvent.click(toggle());
      await pressOn(screen.getByRole('button', { name: 'Send' }), { keepsFocus: true });
      expect([isOpen(), document.activeElement === field()]).toEqual([false, true]);
      fireEvent.click(toggle());
      await pressOn(screen.getByRole('button', { name: 'Elsewhere' }), { keepsFocus: true });
      expect([isOpen(), document.activeElement === field()]).toEqual([false, false]);
    });

    it('gives it to the button when the field would bring up a keyboard or undo a selection', async () => {
      show();
      await pressOn(screen.getByText('words'), { pointerType: 'touch' });
      expect(document.activeElement).toBe(toggle());
      fireEvent.click(toggle());
      document.getSelection()!.selectAllChildren(screen.getByText('words'));
      await pressOn(screen.getByText('words'));
      expect(document.activeElement).toBe(toggle());
      document.getSelection()!.removeAllRanges();
    });
  });

  it('closes when the Tab key leads out of it, but not on the way to its button', () => {
    render(<Field />);
    fireEvent.click(toggle());
    act(() => toggle().focus());
    expect(isOpen()).toBe(true);
    act(() => screen.getAllByRole('tab')[0].focus());
    act(() => screen.getByRole('button', { name: 'Send' }).focus());
    expect([isOpen(), document.activeElement?.textContent]).toEqual([false, 'Send']);
  });

  it('does nothing when the text is full or a letter is being put together', () => {
    render(<Field start="abc" max={4} />);
    fireEvent.compositionStart(field());
    fireEvent.click(toggle());
    fireEvent.click(item('😂'));
    expect(field().value).toBe('abc');
    fireEvent.compositionEnd(field());
    fireEvent.click(item('😂'));
    fireEvent.click(item('😂'));
    expect(textLength(field().value)).toBe(4);
  });

  it('is closed when the field is', () => {
    const { rerender } = render(<Field />);
    fireEvent.click(toggle());
    rerender(<Field disabled />);
    expect([isOpen(), document.activeElement === field()]).toEqual([false, true]);
    // And does not come back by itself.
    rerender(<Field />);
    expect(isOpen()).toBe(false);
  });
});
