// What only App knows for automatic approval: who can give which tab work. Tabs that somebody else
// than the user at this computer can drive, or did, are refused (autoApproveHost.ts).
import { useEffect, useMemo, useRef } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { isMainWindow } from '../mainWindow';
import type { ScheduledJob } from '../scheduler/scheduler';
import { secretaryJobTabs } from '../scheduler/secretaryJobs';
import {
  keepForeignWork, noteAgentSession, setChatDrivenTabs, setClaudeSessionLookup, setOpenTabs, setRelayParents, setSecretaryJobTabs,
  startAutoApprove,
} from './autoApproveHost';
import { chatDrivenTabs, type ChatDrivenConfig } from './chatDriven';
import { CLAUDE_SESSION_REPORTED_EVENT, type ClaudeSessionReport } from './claudeSessionReport';

type Projects = Parameters<typeof chatDrivenTabs>[0];

const tabsOf = (projects: Projects) => projects.flatMap((p) => p.terminals as readonly { id: string; claudeSessionId?: string }[]);

export function useAutoApproveHost({ projects, chats, jobs, isLoaded, parentOf }: {
  projects: Projects;
  chats: ChatDrivenConfig;
  jobs: readonly ScheduledJob[];
  /** `projects` are the saved ones. Before that, an empty list says nothing about the tabs. */
  isLoaded: () => boolean;
  /** The tab that started this one with `agent run`. */
  parentOf: (terminalId: string) => string | undefined;
}): void {
  const latest = useRef({ projects, parentOf });
  latest.current = { projects, parentOf };

  useEffect(() => {
    setRelayParents((id) => latest.current.parentOf(id));
    setClaudeSessionLookup((id) => tabsOf(latest.current.projects).find((tab) => tab.id === id)?.claudeSessionId);
    setOpenTabs((id) => tabsOf(latest.current.projects).some((tab) => tab.id === id));
    const stop = startAutoApprove();
    const listening = isTauri() && isMainWindow()
      ? listen<ClaudeSessionReport>(CLAUDE_SESSION_REPORTED_EVENT, (e) => noteAgentSession(e.payload)) : null;
    listening?.catch(() => { console.error('[AutoApprove] listen failed'); });
    return () => {
      stop();
      void listening?.then((unlisten) => unlisten()).catch(() => {});
    };
  }, []);

  // Once: from then on a tab takes its mark along when it is closed. A list that came up empty may be
  // one that could not be read, so it takes nothing away.
  const isSettled = useRef(false);
  useEffect(() => {
    if (isSettled.current || !isLoaded()) return;
    isSettled.current = true;
    if (projects.length > 0) keepForeignWork(new Set(tabsOf(projects).map((tab) => tab.id)));
  }, [projects]);

  const chatKey = useMemo(() => JSON.stringify(chatDrivenTabs(projects, chats)), [projects, chats]);
  useEffect(() => setChatDrivenTabs(JSON.parse(chatKey) as string[]), [chatKey]);
  const jobKey = useMemo(() => JSON.stringify(secretaryJobTabs(jobs)), [jobs]);
  useEffect(() => setSecretaryJobTabs(JSON.parse(jobKey) as string[]), [jobKey]);
}
