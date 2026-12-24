// The guest's terminal always has the host's columns and rows; only its picture is scaled.

export interface Size { width: number; height: number }

/** Scale (never above 1) and left offset that show all of `natural` inside `area`. */
export function fitTerminal(natural: Size, area: Size): { scale: number; left: number } {
  if (!(natural.width > 0 && natural.height > 0 && area.width > 0 && area.height > 0)) return { scale: 1, left: 0 };
  const scale = Math.min(1, area.width / natural.width, area.height / natural.height);
  return { scale, left: Math.max(0, (area.width - natural.width * scale) / 2) };
}

/** The same point as if the element that starts at `origin` were not scaled. */
export function unscalePoint(
  point: { clientX: number; clientY: number },
  origin: { left: number; top: number },
  scale: number,
): { clientX: number; clientY: number } {
  return {
    clientX: origin.left + (point.clientX - origin.left) / scale,
    clientY: origin.top + (point.clientY - origin.top) / scale,
  };
}
