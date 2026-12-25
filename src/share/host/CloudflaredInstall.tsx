// Installing cloudflared from the ShareDialog: shown under the internet link for as long as this
// computer does not have it. The command runs in a new terminal tab, where the user sees it.
import { useEffect, useRef, useState, type RefObject } from 'react';
import type { InstallPlan, ShareApi } from './shareApi';
import type { ShareStrings } from './strings';
import { useBriefly } from './useShareAction';

/** `remote`: a tab of the project in view is on another computer. */
export type InstallOutcome = 'opened' | 'remote' | 'failed';

/** What the app does for it. */
export interface InstallHost {
  /** Runs the command in a new shell tab. The answer comes when it was typed there, or will not be. */
  run(command: string, tabName: string): Promise<InstallOutcome>;
  /** In the browser. */
  openPage(url: string): void;
}

const LOOK_EVERY_MS = 3_000;
/** A second click, or Enter held down, does not open another tab. */
const REST_MS = 3_000;

export interface CloudflaredInstallProps {
  s: ShareStrings;
  api: ShareApi;
  host: InstallHost;
  /** Where to download it by hand. */
  page: string;
  /** Starting a share just failed because it is missing: looks again right away. */
  failed: boolean;
  /** Has the login shell been asked in this dialog? Once is enough. */
  askedShell: RefObject<boolean>;
  onRun(): void;
  /** It was missing and is there now. `hadFocus`: the focus was in here. */
  onFound(hadFocus: boolean): void;
}

export function CloudflaredInstall({ s, api, host, page, failed, askedShell, onRun, onFound }: CloudflaredInstallProps) {
  const [missing, setMissing] = useState(false);
  const [plan, setPlan] = useState<InstallPlan | null>(null);
  const [outcome, setOutcome] = useState<InstallOutcome | null>(null);
  const [opening, setOpening] = useState(false);
  const [resting, setResting] = useBriefly<true>(REST_MS);
  const box = useRef<HTMLDivElement | null>(null);
  const wasMissing = useRef(false);
  const found = useRef(onFound);
  found.current = onFound;

  // Looks until it is there. The next look waits for the answer of the one before.
  useEffect(() => {
    let left = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = async () => {
      const installed = await api.tunnelCheck({ quick: askedShell.current }).then((check) => check.installed, () => null);
      if (left) return;
      askedShell.current = true;
      if (installed) {
        setMissing(false);
        if (wasMissing.current) found.current(!!box.current?.contains(document.activeElement));
        wasMissing.current = false;
        return;
      }
      if (installed === false) {
        wasMissing.current = true;
        setMissing(true);
      }
      timer = setTimeout(() => { void look(); }, LOOK_EVERY_MS);
    };
    void look();
    return () => { left = true; clearTimeout(timer); };
  }, [api, askedShell, failed]);

  useEffect(() => {
    if (!missing) return;
    let left = false;
    const known = (next: InstallPlan) => { if (!left) setPlan(next); };
    api.tunnelInstallPlan().then(known, () => known({ kind: 'page' }));
    return () => { left = true; };
  }, [api, missing]);

  if (!missing || !plan) return null;
  const byCommand = plan.kind === 'command';
  const wait = opening || !!resting;
  const install = async () => {
    if (wait) return;
    setResting(true);
    if (!byCommand) { host.openPage(page); return; }
    onRun();
    setOutcome(null);
    setOpening(true);
    const next = await host.run(plan.command, s.installTab).catch((): InstallOutcome => 'failed');
    setOpening(false);
    setOutcome(next);
    if (next === 'opened') setResting(true);
  };
  return (
    <div ref={box} className="share-host-address">
      <div className="share-host-missing">
        <p>{byCommand ? s.installText : s.installPageText}</p>
        {byCommand && <code>{plan.command}</code>}
        <div className="share-host-row">
          {/* aria-disabled: `disabled` would take the focus away. */}
          <button type="button" className="ui-button" aria-disabled={wait} onClick={() => { void install(); }}>
            {opening ? s.working : byCommand ? s.install : s.installPage}
          </button>
        </div>
        {outcome && (
          <p role="status">{{ opened: s.installOpened, remote: s.installRemote, failed: s.installFailed }[outcome]}</p>
        )}
      </div>
    </div>
  );
}
