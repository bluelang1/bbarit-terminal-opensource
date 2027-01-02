// Names of people. A guest can write anything as a name, so the marks are elements of their own.

import { Fragment } from 'react';
import type { Person } from '../protocol';
import type { GuestStrings } from './strings';

export interface PersonNameProps {
  name: string;
  host?: boolean;
  /** Chose the name itself. */
  common?: boolean;
  you?: boolean;
  strings: GuestStrings;
  /** false: without the tooltip, where something else opens under the pointer. */
  hint?: boolean;
}

export function PersonName({ name, host, common, you, strings, hint = true }: PersonNameProps) {
  return (
    <span className="share-person">
      {name && <span className="share-name">{name}</span>}
      {host && <>{name && ' '}<span className="share-host-mark">{strings.hostMark}</span></>}
      {you && <> <span>{strings.youMark}</span></>}
      {common && <> <span className="share-common" title={hint ? strings.commonHint : undefined}>{strings.commonMark}</span></>}
    </span>
  );
}

/** The same as plain text, for a screen reader. */
export const personText = ({ name, host, common }: Omit<Person, 'id'> & { host?: boolean }, you: boolean, strings: GuestStrings): string =>
  [name, host && strings.hostMark, you && strings.youMark, common && `(${strings.commonMark})`].filter(Boolean).join(' ');

/** As many names as fit in one line of a phone. */
const SHOWN = 2;

/** Who else writes a request now. */
export function TypingNote({ writers, strings }: { writers: readonly Person[]; strings: GuestStrings }) {
  if (writers.length === 0) return null;
  const more = writers.length - SHOWN;
  return (
    <p className="share-typing">
      {writers.slice(0, SHOWN).map((person, i) => (
        <Fragment key={person.id}>{i > 0 && ', '}<PersonName {...person} strings={strings} /></Fragment>
      ))}
      {more > 0 && strings.andMore(more)}
      {strings.typingAfter(writers.length)}
    </p>
  );
}

/** Everybody who is here, the host first. */
export function PeopleList({ host, people, you, strings }: {
  host: string; people: readonly Person[]; you: string | null; strings: GuestStrings;
}) {
  return (
    <>
      <p className="share-menu-title">{strings.people}</p>
      <ul className="share-people">
        <li><PersonName name={host} host={host !== strings.hostFallback} strings={strings} /></li>
        {people.map(person => <li key={person.id}><PersonName {...person} you={person.id === you} strings={strings} /></li>)}
      </ul>
    </>
  );
}
