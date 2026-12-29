// Has this tab no PTY yet? What is written there would be lost, so `term write` and `agent send` refuse it.

export interface TabStartSigns {
  /** Put off at startup until somebody opens it. */
  isDeferred: boolean;
  /** This window has started it, or attached to it. */
  isStartedHere: boolean;
  isPoppedOut: boolean;
  /** The backend: its PTY lives. */
  askAlive: () => Promise<boolean>;
}

/** Leaves ctl enough of its 4 seconds (CTL_REPLY_MS). */
export const PTY_ASK_MS = 1_000;

export async function isTabNotStarted(tab: TabStartSigns): Promise<boolean> {
  if (!tab.isDeferred || tab.isStartedHere || tab.isPoppedOut) return false;
  // A page that was loaded anew puts off its tabs again, and their PTYs live on.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const noAnswer = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), PTY_ASK_MS); });
  const isAlive = await Promise.race([noAnswer, tab.askAlive().catch(() => false)]);
  clearTimeout(timer);
  return !isAlive;
}
