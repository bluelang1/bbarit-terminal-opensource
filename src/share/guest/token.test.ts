import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseTokenInput, sessionTokenStore, shareIdFromPath, takeTokenFromAddress } from './token';

beforeEach(() => {
  sessionStorage.clear();
  history.replaceState(null, '', '/');
});

describe('shareIdFromPath', () => {
  it('reads the id and nothing else', () => {
    expect(shareIdFromPath('/share/7f3a')).toBe('7f3a');
    expect(shareIdFromPath('/share/7f3a/')).toBe('7f3a');
    expect(shareIdFromPath(`/share/${'a'.repeat(64)}`)).toBe('a'.repeat(64));
    expect(shareIdFromPath(`/share/${'a'.repeat(65)}`)).toBeNull();
    expect(shareIdFromPath('/share/')).toBeNull();
    expect(shareIdFromPath('/share/7f3a/ws')).toBeNull();
    expect(shareIdFromPath('/')).toBeNull();
  });
});

describe('parseTokenInput', () => {
  it('takes a token alone, with spaces around it', () => {
    expect(parseTokenInput('  tok-of-t1\n')).toBe('tok-of-t1');
  });

  it('takes the token out of a whole pasted link', () => {
    expect(parseTokenInput('https://quiet-river.example/share/7f3a#token=tok-of-t1')).toBe('tok-of-t1');
    expect(parseTokenInput('see https://x.example/share/7f3a#token=tok-of-t1 thanks')).toBe('tok-of-t1');
    expect(parseTokenInput('#a=1&token=tok-of-t1&b=2')).toBe('tok-of-t1');
  });

  it('refuses what cannot be a token', () => {
    for (const text of ['', 'short', 'https://x.example/share/7f3a', 'two words here', '#token=', '#token=%E0%A4%A', 'a'.repeat(201)]) {
      expect(parseTokenInput(text)).toBeNull();
    }
  });

  it('does not take a token from a query string', () => {
    expect(parseTokenInput('https://x.example/share/7f3a?token=tok-of-t1')).toBeNull();
  });
});

describe('takeTokenFromAddress', () => {
  it('returns the token and removes it from the address bar', () => {
    history.replaceState(null, '', '/share/7f3a#token=tok-of-t1');
    const entries = history.length;
    expect(takeTokenFromAddress(location, history)).toBe('tok-of-t1');
    expect(location.href).not.toContain('tok-of-t1');
    expect(location.pathname).toBe('/share/7f3a');
    expect(location.hash).toBe('');
    expect(history.length).toBe(entries); // replaced: Back does not bring it back
  });

  it('removes a broken token too, and leaves other hashes alone', () => {
    history.replaceState(null, '', '/share/7f3a#token=no%20good');
    expect(takeTokenFromAddress(location, history)).toBeNull();
    expect(location.hash).toBe('');
    history.replaceState(null, '', '/share/7f3a#top');
    expect(takeTokenFromAddress(location, history)).toBeNull();
    expect(location.hash).toBe('#top');
  });
});

describe('sessionTokenStore', () => {
  it('keeps a token per share for a refresh, in sessionStorage only', () => {
    sessionTokenStore('a').save('tok-of-a1');
    expect(sessionTokenStore('a').load()).toBe('tok-of-a1');
    expect(sessionTokenStore('b').load()).toBeNull();
    expect(localStorage.length).toBe(0);
    sessionTokenStore('a').clear();
    expect(sessionTokenStore('a').load()).toBeNull();
  });

  it('works without storage', () => {
    const store = sessionTokenStore('a', vi.fn(() => { throw new Error('blocked'); }));
    store.save('tok-of-a1');
    store.clear();
    expect(store.load()).toBeNull();
  });
});
