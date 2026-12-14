import type { BrowserTabSummary } from '../shared/protocol';
import { safeUrl } from '../shared/utils';
import { stripUrl } from '../shared/redaction';
// Tabs opened through the bridge are collected into a single reusable Chrome tab
// group named "Roder" (per window) so the user can see, collapse, or close
// everything Roder opened at a glance.
const RODER_TAB_GROUP_TITLE = 'Roder';

export async function addTabToRoderGroup(
  tabId: number | undefined,
  windowId: number | undefined,
): Promise<number | undefined> {
  if (tabId === undefined || !chrome.tabGroups || !chrome.tabs.group) return undefined;
  try {
    const query: chrome.tabGroups.QueryInfo = { title: RODER_TAB_GROUP_TITLE };
    if (windowId !== undefined) query.windowId = windowId;
    const tabIds: [number] = [tabId];
    const existing = await chrome.tabGroups.query(query);
    if (existing.length > 0) {
      return await chrome.tabs.group({ tabIds, groupId: existing[0].id });
    }
    const groupId = await chrome.tabs.group({ tabIds });
    await chrome.tabGroups.update(groupId, { title: RODER_TAB_GROUP_TITLE, color: 'blue' });
    return groupId;
  } catch {
    return undefined;
  }
}

export function summarizeTab(tab?: chrome.tabs.Tab): BrowserTabSummary | undefined {
  if (!tab?.id || tab.incognito || !tab.url || !safeUrl(tab.url)) return undefined;
  return {
    id: tab.id,
    windowId: tab.windowId,
    title: tab.title,
    url: tab.url && stripUrl(tab.url),

    active: Boolean(tab.active),
    groupId: tab.groupId,
  };
}

export async function listTabs(): Promise<BrowserTabSummary[]> {
  const tabs = await chrome.tabs.query({});
  return tabs.map(summarizeTab).filter(Boolean) as BrowserTabSummary[];
}
