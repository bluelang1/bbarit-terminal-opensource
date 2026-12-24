import { useEffect, useRef, useState } from 'react';
import { shareError } from './shareApi';

export type ShareProblem = ReturnType<typeof shareError>;

/** Runs one command at a time and keeps what went wrong. undefined: it failed, or one was running. */
export function useShareAction() {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<ShareProblem | null>(null);
  const running = useRef(false);

  const run = async <T,>(work: () => Promise<T>): Promise<{ value: T } | undefined> => {
    if (running.current) return undefined;
    running.current = true;
    setBusy(true);
    setProblem(null);
    try {
      return { value: await work() };
    } catch (error) {
      setProblem(shareError(error));
      return undefined;
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  return { busy, problem, run, clearProblem: () => setProblem(null) };
}

/** A value that goes back to null after `ms`. */
export function useBriefly<T>(ms: number): [T | null, (value: T) => void] {
  const [value, setValue] = useState<T | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return [value, (next) => {
    clearTimeout(timer.current);
    setValue(() => next);
    timer.current = setTimeout(() => setValue(null), ms);
  }];
}
