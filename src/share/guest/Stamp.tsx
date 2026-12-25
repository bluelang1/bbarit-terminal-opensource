// The comic parts that are drawn. SVG elements in the page: its CSP allows no images.

/** How far (of 100) each point reaches, uneven like drawn by hand. */
const SPIKES = [97, 90, 99, 92, 95, 91, 98, 89, 96, 91, 99, 90, 96, 92, 98, 91];
const BURST = Array.from({ length: SPIKES.length * 2 }, (_, i) => {
  // Two points on each side, none straight to the left or right: those get too long and thin.
  const angle = ((i + 1) / SPIKES.length) * Math.PI;
  const radius = i % 2 ? 75 + (i % 3) * 2 : SPIKES[i / 2];
  return `${(100 + Math.cos(angle) * radius).toFixed(1)},${(60 + Math.sin(angle) * radius * 0.58).toFixed(1)}`;
}).join(' ');

/** A word in a burst. Only decoration: the text beside it says the same. */
export function Stamp({ word, tone }: { word: string; tone: 'yellow' | 'cyan' | 'pink' | 'red' | 'mint' }) {
  return (
    <div className="share-stamp" data-tone={tone} aria-hidden="true">
      <svg viewBox="0 0 200 120" preserveAspectRatio="none"><polygon points={BURST} /></svg>
      <span>{word}</span>
    </div>
  );
}

/** An empty speech bubble. */
export function EmptyBubble() {
  return (
    <svg className="share-empty-bubble" viewBox="0 0 96 72" width="96" height="72" aria-hidden="true">
      <path d="M9 12C22 4 74 3 87 11c5 8 4 28-1 36-9 6-26 7-41 6L27 67l3-15C20 51 13 50 9 46 3 38 4 20 9 12Z" />
      <path d="M29 29.500h.01M48 28.500h.01M67 29.500h.01" />
    </svg>
  );
}
