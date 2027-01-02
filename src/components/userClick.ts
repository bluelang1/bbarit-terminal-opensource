import type { SyntheticEvent } from 'react';

/** A click or key press of the person at this computer, not a click made by a script (`bbarit-ctl js`). */
export const isUserClick = (e: SyntheticEvent): boolean => e.nativeEvent.isTrusted;
