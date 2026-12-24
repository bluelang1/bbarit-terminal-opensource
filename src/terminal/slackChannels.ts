import { invoke } from '@tauri-apps/api/core';

export interface SlackChannel {
  id: string;
  name: string;
}

/** Slack gives a page at a time; a workspace with more channels than this needs the id typed in. */
const MAX_PAGES = 10;

/** The workspace's channels (`conversations.list`). Throws with Slack's reason, such as a missing scope. */
export async function fetchSlackChannels(token: string): Promise<SlackChannel[]> {
  const out: SlackChannel[] = [];
  let cursor = '';
  for (let page = 0; page < MAX_PAGES; page++) {
    const resp = await invoke<{ status: number; body: string }>('http_request', {
      input: {
        method: 'GET',
        url: `https://slack.com/api/conversations.list?types=public_channel,private_channel&limit=200&exclude_archived=true${cursor && `&cursor=${encodeURIComponent(cursor)}`}`,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      },
    });
    if (resp.status >= 400) throw new Error(`Slack API error: HTTP ${resp.status}`);
    const data = JSON.parse(resp.body);
    if (!data.ok || !Array.isArray(data.channels)) {
      throw new Error(`Slack API error: ${data.error ?? 'unknown'}${data.needed ? ` (${data.needed})` : ''}`);
    }
    out.push(...data.channels.map((c: SlackChannel) => ({ id: c.id, name: c.name })));
    cursor = data.response_metadata?.next_cursor ?? '';
    if (!cursor) break;
  }
  return out;
}
