// Phase-1 demo media for the getting-started guide: one small CSS/SVG mock per
// step, animated in src/pages/GuidePage.css (motion stops under
// prefers-reduced-motion). Phase 2 may swap these for recorded clips.
import type { ReactNode } from 'react';
import { ExternalLink, Gauge, Hourglass, Layers, Pin } from 'lucide-react';
import type { GuideStepId } from './steps';

function WindowFrame({ children, className = '' }: { children: ReactNode; className?: string }) {
  return (
    <div className={`gi-window ${className}`}>
      <div className="gi-window-bar">
        <span className="gi-dot gi-dot-r" />
        <span className="gi-dot gi-dot-y" />
        <span className="gi-dot gi-dot-g" />
      </div>
      {children}
    </div>
  );
}

function TermLines({ count = 4, className = '' }: { count?: number; className?: string }) {
  return (
    <div className={`gi-term ${className}`}>
      {Array.from({ length: count }, (_, i) => (
        <span key={i} className="gi-term-line" style={{ width: `${48 + ((i * 37) % 45)}%` }} />
      ))}
    </div>
  );
}

function ProjectIllustration() {
  return (
    <WindowFrame>
      <div className="gi-tabs">
        <span className="gi-tab gi-tab-a">api</span>
        <span className="gi-tab gi-tab-b">web</span>
        <span className="gi-tab gi-tab-new">my-app</span>
        <span className="gi-plus">+</span>
      </div>
      <div className="gi-folder-drop">
        <svg viewBox="0 0 48 40" width="54" height="45" aria-hidden="true">
          <path d="M2 8a4 4 0 0 1 4-4h12l5 5h19a4 4 0 0 1 4 4v21a4 4 0 0 1-4 4H6a4 4 0 0 1-4-4z" fill="#f5b942" />
          <path d="M2 15h44v19a4 4 0 0 1-4 4H6a4 4 0 0 1-4-4z" fill="#fcd27a" />
        </svg>
        <span className="gi-folder-name">~/my-app</span>
      </div>
      <TermLines count={3} className="gi-term-faint" />
    </WindowFrame>
  );
}

function AiTerminalIllustration() {
  return (
    <WindowFrame>
      <div className="gi-tabs">
        <span className="gi-tab gi-tab-a">zsh</span>
        <span className="gi-spark">✨<small>▾</small></span>
      </div>
      <div className="gi-menu">
        <span className="gi-menu-item">Claude</span>
        <span className="gi-menu-item">Claude (new)</span>
        <span className="gi-menu-item">Codex</span>
        <span className="gi-menu-item">Gemini</span>
      </div>
      <TermLines count={3} className="gi-term-faint" />
    </WindowFrame>
  );
}

function StatusIllustration() {
  return (
    <WindowFrame>
      <div className="gi-tabs gi-tabs-status">
        <span className="gi-tab gi-tab-status"><i className="gi-status gi-status-busy" />Claude</span>
        <span className="gi-tab gi-tab-status"><i className="gi-status gi-status-blocked" />Codex</span>
        <span className="gi-tab gi-tab-status"><i className="gi-status gi-status-done" />Gemini</span>
      </div>
      <div className="gi-approval">
        <span className="gi-approval-icon">!</span>
        <span className="gi-approval-text" />
        <span className="gi-approval-btn">Allow</span>
      </div>
      <TermLines count={3} />
    </WindowFrame>
  );
}

// The right prompt panel on its third tab (approval requests): numbered rows, oldest first.
function ApprovalsIllustration() {
  return (
    <div className="gi-git">
      <div className="gi-git-panel gi-approvals-panel">
        <div className="gi-approvals-tabs">
          <span className="gi-approvals-tab" />
          <span className="gi-approvals-tab" />
          <span className="gi-approvals-tab gi-approvals-tab-on"><b className="gi-approvals-count">3</b></span>
        </div>
        {['1', '2', '3'].map((n, i) => (
          <div key={n} className={`gi-git-row${i === 0 ? ' gi-hints-picked' : ''}`}>
            <b className="gi-approvals-num">{n}</b>
            <span className={`gi-git-file${i === 1 ? ' gi-short' : i === 2 ? ' gi-shorter' : ''}`} />
          </div>
        ))}
      </div>
      <div className="gi-keys">
        <span className="gi-key gi-key-1">⌘ ⇧ K</span>
        <span className="gi-key gi-key-2">↓</span>
        <span className="gi-key gi-key-3">Enter</span>
      </div>
    </div>
  );
}

function KeepRunningIllustration() {
  return (
    <div className="gi-keep">
      <WindowFrame className="gi-keep-window">
        <TermLines count={4} />
      </WindowFrame>
      <div className="gi-keep-bg">
        <span className="gi-keep-badge"><i className="gi-status gi-status-busy" /> running</span>
        <div className="gi-keep-scroll">
          <TermLines count={8} className="gi-term-scroll" />
        </div>
      </div>
    </div>
  );
}

function GitKeysIllustration() {
  return (
    <div className="gi-git">
      <div className="gi-git-panel">
        <div className="gi-git-head">
          <span className="gi-git-title">Git</span>
          <span className="gi-git-ext" title="Repository page">↗</span>
        </div>
        <div className="gi-git-row"><b className="gi-add">M</b><span className="gi-git-file" /><em>+12 −3</em></div>
        <div className="gi-git-row"><b className="gi-add">A</b><span className="gi-git-file gi-short" /><em>+40</em></div>
        <div className="gi-git-row"><b className="gi-del">D</b><span className="gi-git-file gi-shorter" /><em>−18</em></div>
      </div>
      <div className="gi-keys">
        <span className="gi-key gi-key-1">Enter</span>
        <span className="gi-key gi-key-2">⇧ Enter</span>
        <span className="gi-key gi-key-3">⌘ Enter</span>
      </div>
    </div>
  );
}

function HintsIllustration() {
  return (
    <div className="gi-hints">
      <div className="gi-hints-list">
        {['1', '2', '3'].map((label, i) => (
          <div key={label} className={`gi-hints-row${i === 1 ? ' gi-hints-picked' : ''}`}>
            <b className="gi-hints-badge">{label}</b>
            <span className="gi-git-file" />
          </div>
        ))}
      </div>
      <div className="gi-keys">
        <span className="gi-key gi-key-1">⌘ J</span>
        <span className="gi-key gi-key-2">2</span>
      </div>
    </div>
  );
}

function WindowPinIllustration() {
  return (
    <div className="gi-hints">
      <div className="gi-hints-list">
        {[Layers, Pin].map((Icon, i) => (
          <div key={i} className="gi-hints-row gi-hints-picked">
            <b className="gi-hints-badge"><Icon size={12} strokeWidth={2.5} style={{ display: 'block' }} /></b>
            <span className="gi-git-file" />
          </div>
        ))}
      </div>
    </div>
  );
}

function TeamStatusIllustration() {
  return (
    <div className="gi-hints">
      <div className="gi-hints-list">
        {[Gauge, Hourglass, ExternalLink].map((Icon, i) => (
          <div key={i} className={`gi-hints-row${i === 0 ? ' gi-hints-picked' : ''}`}>
            <b className="gi-hints-badge"><Icon size={12} strokeWidth={2.5} style={{ display: 'block' }} /></b>
            <span className="gi-git-file" />
          </div>
        ))}
      </div>
    </div>
  );
}

function ShareTabIllustration() {
  return (
    <WindowFrame>
      <div className="gi-tabs">
        <span className="gi-tab gi-tab-a">Claude</span>
        <span className="gi-tab gi-tab-b">zsh</span>
      </div>
      <div className="gi-menu">
        <span className="gi-menu-item">Share this tab…</span>
        <span className="gi-menu-item">Link + token</span>
      </div>
      <TermLines count={3} className="gi-term-faint" />
    </WindowFrame>
  );
}

// 8x8 pixel octopus, two frames for the walk cycle.
const OCTO_BODY = [
  '..oooo..',
  '.oxxxxo.',
  'oxwxxwxo',
  'oxxxxxxo',
  'oxxxxxxo',
  '.oxxxxo.',
];
const OCTO_LEGS = ['o.o..o.o', '.o.oo.o.'];

function PixelOcto({ frame }: { frame: 0 | 1 }) {
  const rows = [...OCTO_BODY, OCTO_LEGS[frame]];
  const fill: Record<string, string> = { o: '#3b1f47', x: '#ff7aa8', w: '#fff8ec' };
  return (
    <g className={`gi-octo-frame gi-octo-frame-${frame}`}>
      {rows.flatMap((row, y) =>
        row.split('').map((c, x) => (c === '.' ? null : <rect key={`${x}-${y}`} x={x} y={y} width="1.02" height="1.02" fill={fill[c]} />)),
      )}
    </g>
  );
}

function PetIllustration() {
  return (
    <div className="gi-desk">
      <div className="gi-desk-sun" />
      <div className="gi-pet-walker">
        <span className="gi-pet-bubble">done!</span>
        <svg className="gi-pet" viewBox="0 0 8 7" width="56" height="49" shapeRendering="crispEdges" aria-hidden="true">
          <PixelOcto frame={0} />
          <PixelOcto frame={1} />
        </svg>
      </div>
      <div className="gi-dock">
        <span /><span /><span className="gi-dock-app" /><span />
      </div>
    </div>
  );
}

export function StepIllustration({ id }: { id: GuideStepId }) {
  switch (id) {
    case 'project': return <ProjectIllustration />;
    case 'ai-terminal': return <AiTerminalIllustration />;
    case 'status': return <StatusIllustration />;
    case 'approvals': return <ApprovalsIllustration />;
    case 'auto-approve': return (
      <WindowFrame>
        <TermLines count={3} className="gi-term-faint" />
        <div className="gi-menu">
          <span className="gi-menu-item">☑ Approve automatically</span>
          <span className="gi-menu-item">❯ 1. Yes</span>
        </div>
      </WindowFrame>
    );
    case 'keep-running': return <KeepRunningIllustration />;
    case 'git-keys': return <GitKeysIllustration />;
    case 'hints': return <HintsIllustration />;
    case 'window-pin': return <WindowPinIllustration />;
    case 'team-status': return <TeamStatusIllustration />;
    case 'share-tab': return <ShareTabIllustration />;
    case 'share-requests': return (
      <WindowFrame>
        <TermLines count={3} className="gi-term-faint" />
        <div className="gi-menu">
          <span className="gi-menu-item">☑ Allow others to type</span>
          <span className="gi-menu-item">[guest Mina] …</span>
        </div>
      </WindowFrame>
    );
    case 'request-window': return (
      <WindowFrame>
        <TermLines count={3} className="gi-term-faint" />
        <div className="gi-menu">
          <span className="gi-menu-item">▶ Mina … [Send] ✕</span>
          <span className="gi-menu-item">2 Me … ✕</span>
        </div>
      </WindowFrame>
    );
    case 'pet': return <PetIllustration />;
  }
}
