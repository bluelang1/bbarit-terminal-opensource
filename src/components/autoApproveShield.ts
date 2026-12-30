/**
 * The shield of automatic approval (AutoApproveTabButton). What reacts to a press in the capture phase,
 * before the shield can stop the event, asks this first: a pane that selects itself, and the listener
 * that takes the keyboard focus from the terminal.
 */
export const isAutoApproveShield = (target: EventTarget | null): boolean =>
  target instanceof Element && target.closest('.tab-auto-approve') !== null;
