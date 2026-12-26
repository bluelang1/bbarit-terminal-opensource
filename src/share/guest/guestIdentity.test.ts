import { afterEach, describe, expect, it } from 'vitest';
import { cleanName, guestNameProblem as hostNameProblem } from '../host/guestName';
import { cleanGuestName, guestNameProblem, isCommonToken, newGuestKey, storedGuestIdentity } from './guestIdentity';

afterEach(() => { localStorage.clear(); });

describe('storedGuestIdentity', () => {
  it('makes one random key per share and keeps it', () => {
    const key = storedGuestIdentity('a').key();
    expect(key).toMatch(/^[A-Za-z0-9_-]{22,64}$/);
    expect(storedGuestIdentity('a').key()).toBe(key);
    expect(storedGuestIdentity('b').key()).not.toBe(key);
    expect(newGuestKey()).not.toBe(newGuestKey());
  });

  it('keeps the name with it, and forgets only the name', () => {
    const identity = storedGuestIdentity('a');
    const key = identity.key();
    expect(identity.name()).toBeNull();
    identity.setName('민수');
    expect([storedGuestIdentity('a').name(), storedGuestIdentity('a').key(), storedGuestIdentity('b').name()]).toEqual(['민수', key, null]);
    identity.setName(null);
    expect([storedGuestIdentity('a').name(), storedGuestIdentity('a').key()]).toEqual([null, key]);
  });

  it('makes a new key when the stored one is not a key', () => {
    for (const stored of ['{', 'null', '[]', '{"key":"short","name":"   "}', '{"key":7,"name":{}}']) {
      localStorage.setItem('bbarit-share-guest:a', stored);
      const identity = storedGuestIdentity('a');
      expect(identity.key()).toMatch(/^[A-Za-z0-9_-]{32}$/);
      expect(identity.name()).toBeNull();
    }
  });

  it('works without storage, for as long as the page is open', () => {
    const identity = storedGuestIdentity('a', () => { throw new Error('blocked'); });
    const key = identity.key();
    identity.setName('민수');
    expect([identity.key(), identity.name()]).toEqual([key, '민수']);
  });
});

describe('names', () => {
  it('are cleaned and judged like the names of invites', () => {
    const raws = ['  민수  ', '민수'.normalize('NFD'), 'a\u202eb\u200f', 'two\t\n words\u0085here', '\u200e', '', '😀'.repeat(60), '😀'.repeat(61)];
    for (const raw of raws) {
      const name = cleanGuestName(raw);
      expect(name).toBe(cleanName(raw));
      expect(!guestNameProblem(name)).toBe(!hostNameProblem(cleanName(raw), []));
    }
    expect(cleanGuestName(raws[3])).toBe('two words here');
    expect(raws.map(raw => guestNameProblem(cleanGuestName(raw)))).toEqual([null, null, null, null, 'empty', 'empty', null, 'tooLong']);
  });

  it('have nothing invisible in them, so that two names cannot look the same', () => {
    const hidden = '\u{e0041}\u061c\u200b\u200d\ufeff\u2800\u3164\ufe0f\u{e0100}\u202e';
    for (const clean of [cleanGuestName, cleanName]) {
      expect(clean(`${hidden}Jos${hidden}e${hidden}\u0301 `)).toBe('Jos\u00e9');
      expect(clean(hidden)).toBe('');
    }
    expect(hostNameProblem('민수', [{ name: `민${hidden}수`, revokedAt: null }])).toBe('nameTaken');
  });

  it('are needed only for a token for several people', () => {
    expect([isCommonToken('bbg_tok-of-t1'), isCommonToken('bbs_tok-of-t1'), isCommonToken('tok-of-t1')]).toEqual([true, false, false]);
  });
});
