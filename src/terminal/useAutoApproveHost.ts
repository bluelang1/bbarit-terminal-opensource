// What only App knows for automatic approval: who can give which tab work. Tabs that somebody else
// than the user at this computer can drive, or did, are refused (autoApproveHost.ts).
import { useEffect, useMemo, useRef } from 'react';
import { isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { isMainWindow } from '../mainWindow';
import type { ScheduledJob } from '../scheduler/scheduler';
import { secretaryJobTabs } from '../scheduler/secretaryJobs';
import {
  noteAgentSession, setChatDrivenTabs, setClaudeSessionLookup, setRelayParents, setSecretaryJobTabs, startAutoApprove,
} from './autoApproveHost';
import { chatDrivenTabs, type ChatDrivenConfig } from './chatDriven';
import { CLAUDE_SESSION_REPORTED_EVENT, type ClaudeSessionReport } from './claudeSessionReport';

type Projects = Parameters<typeof chatDrivenTabs>[0];

export function useAutoApproveHost({ projects, chats, jobs, parentOf }: {
  projects: Projects;
  chats: ChatDrivenConfig;
  jobs: readonly ScheduledJob[];
  /** The tab that started this one with `agent run`. */
  parentOf: (terminalId: string) => string | undefined;
}): void {
  const latest = useRef({ projects, parentOf });
  latest.current = { projects, parentOf };

  useEffect(() => {
    setRelayParents((id) => latest.current.parentOf(id));
    setClaudeSessionLookup((id) => (
      latest.current.projects.flatMap((p) => p.terminals as readonly { id: string; claudeSessionId?: string }[]).find((tab) => tab.id === id)?.claudeSessionId
    ));
    const stop = startAutoApprove();
    const listening = isTauri() && isMainWindow()
      ? listen<ClaudeSessionReport>(CLAUDE_SESSION_REPORTED_EVENT, (e) => noteAgentSession(e.payload)) : null;
    listening?.catch(() => { console.error('[AutoApprove] listen failed'); });
    return () => {
      stop();
      void listening?.then((unlisten) => unlisten()).catch(() => {});
    };
  }, []);

  const chatKey = useMemo(() => JSON.stringify(chatDrivenTabs(projects, chats)), [projects, chats]);
  useEffect(() => setChatDrivenTabs(JSON.parse(chatKey) as string[]), [chatKey]);
  const jobKey = useMemo(() => JSON.stringify(secretaryJobTabs(jobs)), [jobs]);
  useEffect(() => setSecretaryJobTabs(JSON.parse(jobKey) as string[]), [jobKey]);
}
