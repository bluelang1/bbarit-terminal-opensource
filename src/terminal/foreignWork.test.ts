import { describe, expect, it, vi } from 'vitest';
import { createForeignWork } from './foreignWork';

const T = 't1';

function setup(saved: string | null = null, sessionOf: (id: string) => string | undefined = () => undefined) {
  const store = { value: saved };
  const changed = vi.fn();
  const work = createForeignWork({ load: () => store.value, save: (v) => { store.value = v; }, sessionOf, changed });
  return { work, store, changed };
}

describe('the mark of a tab that somebody else gave work', () => {
  it('is set once, keeps its first reason and tells later', async () => {
    const { work, changed } = setup();
    expect(work.reasonOf(T)).toBeNull();
    work.note(T, 'guests');
    work.note(T, 'chat');
    expect(work.reasonOf(T)).toBe('guests');
    expect(work.reasonOf('other')).toBeNull();
    // Not at once: a job can start inside a state update of React.
    expect(changed).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('goes when the agent quit and a new conversation started', () => {
    const { work } = setup();
    work.note(T, 'chat');
    work.agentGone(T);
    expect(work.reasonOf(T)).toBe('chat');
    work.session(T, 's2', 'startup');
    expect(work.reasonOf(T)).toBeNull();
  });

  it.each(['resume', 'clear', 'compact', '', undefined])('stays when the session began by "%s"', (source) => {
    const { work } = setup();
    work.note(T, 'guests');
    work.agentGone(T);
    work.session(T, 's2', source);
    expect(work.reasonOf(T)).toBe('guests');
  });

  it('stays when a session is reported while the agent never quit, as by a second one inside it', () => {
    const { work } = setup();
    work.note(T, 'guests');
    work.session(T, 's2', 'startup');
    expect(work.reasonOf(T)).toBe('guests');
    // The end of the agent counts for the next session only.
    work.agentGone(T);
    work.session(T, 's3', 'resume');
    work.session(T, 's4', 'startup');
    expect(work.reasonOf(T)).toBe('guests');
  });

  it('comes back with the conversation it belongs to, in any tab', () => {
    const { work } = setup();
    work.session(T, 's1', 'startup');
    work.note(T, 'guests');
    work.agentGone(T);
    work.session(T, 's2', 'startup');
    expect(work.reasonOf(T)).toBeNull();
    work.session('t2', 's1', 'resume');
    expect(work.reasonOf('t2')).toBe('guests');
  });

  it('knows the conversation of a tab that reported it before the app started', () => {
    const { work } = setup(null, () => 's1');
    work.note(T, 'chat');
    work.agentGone(T);
    work.session(T, 's2', 'startup');
    work.session(T, 's1', 'resume');
    expect(work.reasonOf(T)).toBe('chat');
  });

  it('goes with its conversation when the user allows it again', () => {
    const { work } = setup();
    work.session(T, 's1', 'startup');
    work.note(T, 'relay');
    work.clear(T);
    expect(work.reasonOf(T)).toBeNull();
    work.session(T, 's1', 'resume');
    expect(work.reasonOf(T)).toBeNull();
  });

  it('is there after a restart of the app, as the agent may have gone on without it', () => {
    const first = setup();
    first.work.session(T, 's1', 'startup');
    first.work.note(T, 'secretary');
    const { work } = setup(first.store.value);
    expect(work.reasonOf(T)).toBe('secretary');
    work.session('t2', 's1', 'resume');
    expect(work.reasonOf('t2')).toBe('secretary');
    work.drop(T);
    expect(setup(first.store.value).work.reasonOf(T)).toBe('secretary');
  });

  it('is forgotten with the tab', () => {
    const { work, store } = setup();
    work.note(T, 'guests');
    work.drop(T);
    expect(work.reasonOf(T)).toBeNull();
    expect(setup(store.value).work.reasonOf(T)).toBeNull();
  });

  it.each(['nonsense', '{}', '{"tabs":1}', '{"tabs":[["t1",{"reason":"x"}]],"sessions":[3]}'])('starts empty from %s', (saved) => {
    expect(setup(saved).work.reasonOf(T)).toBeNull();
  });
});
