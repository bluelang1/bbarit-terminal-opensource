// Asks a guest for a name when the invitation is for several people.

import { useState, type FormEvent } from 'react';
import { MAX_NAME_CHARS } from '../protocol';
import { cleanGuestName, guestNameProblem } from './guestIdentity';
import { Stamp } from './Stamp';
import type { GuestStrings } from './strings';

export function NameForm({ strings, refused, onName }: {
  strings: GuestStrings;
  /** The name the server did not take. */
  refused?: string;
  onName(name: string): void;
}) {
  const [text, setText] = useState(refused ?? '');
  const [problem, setProblem] = useState(refused === undefined ? '' : strings.nameRefused);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const name = cleanGuestName(text);
    const wrong = guestNameProblem(name);
    if (!wrong) onName(name);
    else setProblem(wrong === 'empty' ? strings.nameEmpty : strings.nameTooLong(MAX_NAME_CHARS));
  };
  return (
    <div className="share-token">
      <form onSubmit={submit}>
        <Stamp word={strings.stamp.name} tone="mint" />
        <p className="share-token-product">BBARIT Terminal</p>
        <p>{strings.nameIntro}</p>
        <h2>{strings.nameTitle}</h2>
        {problem && <p className="share-token-problem" role="alert">{problem}</p>}
        <p>{strings.nameHint}</p>
        <input
          aria-label={strings.nameLabel}
          value={text}
          onChange={event => { setText(event.target.value); setProblem(''); }}
          // Enter that ends a Korean word is for the input method, in Safari with key code 229.
          onKeyDown={event => { if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault(); }}
          autoComplete="nickname"
          autoCapitalize="off"
          spellCheck={false}
          autoFocus
        />
        <button type="submit" className="share-primary">{strings.nameSubmit}</button>
      </form>
    </div>
  );
}
