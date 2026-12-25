// Installing cloudflared from the ShareDialog: shown under the internet link for as long as this
// computer does not have it. The command runs in a new terminal tab, where the user sees it.
import { useEffect, useRef, useState } from 'react';
import type { InstallPlan, ShareApi } from './shareApi';
import type { ShareStrings } from './strings';

/** What the app does for it. */
export interface InstallHost {
  /** Runs the command in a new shell tab. `remote`: a tab of the project in view is on another computer. */
  run(command: string, tabName: string): 'opened' | 'remote' | 'failed';
  /** In the browser. */
  openPage(url: string): void;
}

const LOOK_EVERY_MS = 3_000;

export interface CloudflaredInstallProps {
  s: ShareStrings;
  api: ShareApi;
  host: InstallHost;
  /** Where to download it by hand. */
  page: string;
  /** It was missing and is there now. `hadFocus`: the focus was in here. */
  onFound(hadFocus: boolean): void;
}

export function CloudflaredInstall({ s, api, host, page, onFound }: CloudflaredInstallProps) {
  const [missing, setMissing] = useState(false);
  const [plan, setPlan] = useState<InstallPlan | null>(null);
  const [outcome, setOutcome] = useState<ReturnType<InstallHost['run']> | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  const found = useRef(onFound);
  found.current = onFound;

  // Looks until it is there. The next look waits for the answer of the one before.
  useEffect(() => {
    let left = false;
    let wasMissing = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = async () => {
      const installed = await api.tunnelCheck().then((check) => check.installed, () => null);
      if (left) return;
      if (installed) {
        setMissing(false);
        if (wasMissing) found.current(!!box.current?.contains(document.activeElement));
        return;
      }
      if (installed === false) {
        wasMissing = true;
        setMissing(true);
      }
      timer = setTimeout(() => { void look(); }, LOOK_EVERY_MS);
    };
    void look();
    return () => { left = true; clearTimeout(timer); };
  }, [api]);

  useEffect(() => {
    if (!missing) return;
    let left = false;
    const known = (next: InstallPlan) => { if (!left) setPlan(next); };
    api.tunnelInstallPlan().then(known, () => known({ kind: 'page' }));
    return () => { left = true; };
  }, [api, missing]);

  if (!missing || !plan) return null;
  const byCommand = plan.kind === 'command';
  return (
    <div ref={box} className="share-host-address">
      <div className="share-host-missing">
        <p>{byCommand ? s.installText : s.installPageText}</p>
        {byCommand && <code>{plan.command}</code>}
        <div className="share-host-row">
          <button
            type="button"
            className="ui-button"
            onClick={(e) => {
              // A double click opens one tab, not two.
              if (e.detail > 1) return;
              if (byCommand) setOutcome(host.run(plan.command, s.installTab));
              else host.openPage(page);
            }}
          >
            {byCommand ? s.install : s.installPage}
          </button>
        </div>
        {outcome && (
          <p role="status">{{ opened: s.installOpened, remote: s.installRemote, failed: s.installFailed }[outcome]}</p>
        )}
      </div>
    </div>
  );
}
