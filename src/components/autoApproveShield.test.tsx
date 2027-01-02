// The shield in the header of a pane (every layout without the tab row): always there, and a press on it
// is not a press on the pane, which selects itself in the capture phase.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => {
  (globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  return { setChoice: vi.fn() };
});
// A terminal in which automatic approval is possible and off.
vi.mock('../terminal/autoApproveHost', () => ({
  autoApprove: { setChoice: host.setChoice },
  useAutoApproveTab: () => ({ choice: 'follow', applies: false, refusal: null, isOnlyMarked: false, count: 0, globalOn: false }),
}));
// Every event a test can make is untrusted.
vi.mock('./userClick', () => ({ isUserClick: () => true }));

import { DashboardLayout } from '../split/DashboardLayout';
import { AutoApproveTabButton } from './AutoApproveControls';
import { isAutoApproveShield } from './autoApproveShield';

let container: HTMLDivElement;
let root: Root;
const render = (ui: React.ReactNode) => act(async () => { root.render(ui); });
const shields = () => [...container.querySelectorAll<HTMLElement>('.tab-auto-approve')];
const fire = async (el: Element, ...types: string[]) => {
  const events = types.map((type) => new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 }));
  await act(async () => { events.forEach((e) => el.dispatchEvent(e)); });
  return events;
};
const DOUBLE_CLICK = ['mousedown', 'click', 'mousedown', 'click', 'dblclick'];

beforeEach(() => {
  host.setChoice.mockClear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
});

describe('the shield in the header of a pane', () => {
  it('is there while off, unlike in a tab in the background', async () => {
    await render(<AutoApproveTabButton terminalId="a" cliType="claude" isInView={false} />);
    expect(shields()).toHaveLength(0);
    await render(<AutoApproveTabButton terminalId="a" cliType="claude" isInView />);
    expect(shields().map((el) => el.dataset.look)).toEqual(['followOff']);
  });

  it('keeps its presses from the pane', async () => {
    const pane = { select: vi.fn(), press: vi.fn(), click: vi.fn(), maximise: vi.fn() };
    await render(
      <div onMouseDownCapture={(e) => { if (!isAutoApproveShield(e.target)) pane.select(); }} onMouseDown={pane.press} onClick={pane.click} onDoubleClick={pane.maximise}>
        <AutoApproveTabButton terminalId="a" cliType="claude" isInView />
        <b>name</b>
      </div>,
    );
    const [down] = await fire(shields()[0].querySelector('svg')!, ...DOUBLE_CLICK);
    expect(host.setChoice.mock.calls).toEqual([['a', 'on'], ['a', 'on']]);
    // No drag of the header, and the keyboard focus stays.
    expect(down.defaultPrevented).toBe(true);
    for (const reached of Object.values(pane)) expect(reached).not.toHaveBeenCalled();
    await fire(container.querySelector('b')!, ...DOUBLE_CLICK);
    for (const reached of Object.values(pane)) expect(reached).toHaveBeenCalled();
  });

  it('does not select a pane of the dashboard', async () => {
    const onActivate = vi.fn();
    await render(
      <DashboardLayout
        terminalIds={['a', 'b']} activeTerminalId="a" layoutData={undefined}
        onLayoutChange={() => {}} onTogglePin={() => {}} onActivate={onActivate}
        renderTerminal={() => null}
        renderHeader={(id) => <><AutoApproveTabButton terminalId={id} cliType="claude" isInView /><b>{id}</b></>}
      />,
    );
    expect(shields()).toHaveLength(2);
    await fire(shields()[1], 'mousedown', 'click');
    expect(host.setChoice).toHaveBeenCalledWith('b', 'on');
    expect(onActivate).not.toHaveBeenCalled();
    await fire(container.querySelectorAll('b')[1], 'mousedown', 'click');
    expect(onActivate).toHaveBeenCalledWith('b');
  });
});

// The pane headers are copies of one another in App.tsx, which is too large to render here.
describe('the pane blocks of App.tsx', () => {
  const app = readFileSync(path.resolve(__dirname, '../App.tsx'), 'utf8');

  it('have one shield each, next to the one of the tab row', () => {
    // One mount is the host for tabs that are not on the screen: no header.
    const panes = app.match(/<MainGridTerminal\s/g)!.length - 1;
    expect(panes).toBe(6);
    expect(app.match(/<AutoApproveTabButton [^>]*isInView \/>/g)).toHaveLength(panes);
    expect(app.match(/<AutoApproveTabButton /g)).toHaveLength(panes + 1);
  });

  it('do not select themselves by a press on it', () => {
    const selecting = [...app.matchAll(/onMouseDownCapture=[^]{0,300}/g)].map((m) => m[0]).filter((s) => s.includes('activeTerminalId: terminal.id'));
    // The dashboard does it in DashboardLayout.
    expect(selecting).toHaveLength(5);
    for (const handler of selecting) expect(handler).toMatch(/if \(isAutoApproveShield\(e\.target\)\) return;[^]*activeTerminalId/);
  });
});
