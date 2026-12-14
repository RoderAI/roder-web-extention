import type { AgentCommand, BridgeSettings, BrowserTabSummary } from '../shared/protocol';
import { stripUrl } from '../shared/redaction';
import { safeUrl } from '../shared/utils';
import { checkPermission } from './permissions';
import { content, serial } from './page';

type StagedFile = { name: string; type: string; data: string };
let staged:
  { file: StagedFile; ref: string; tabId: number; origin: string; token: string; expires: number } | undefined;
export function clearFile() {
  staged = undefined;
}

export async function stageFile(tab: BrowserTabSummary, file: StagedFile) {
  if (!tab.active || !tab.url || !file.name || file.data.length > 14_000_000)
    throw Error('Select a file up to 10 MiB on an active web tab.');
  const token = (await content(tab.id, { type: 'ping' })).documentToken;
  const ref = crypto.randomUUID();
  staged = { file, ref, tabId: tab.id, token, origin: new URL(tab.url).origin, expires: Date.now() + 600000 };
  setTimeout(() => {
    if (staged?.ref === ref) clearFile();
  }, 600000);
  return ref;
}

export async function upload(
  tab: BrowserTabSummary,
  command: Extract<AgentCommand, { type: 'page/upload' }>,
  signal?: AbortSignal,
) {
  return serial(tab.id, async () => {
    const item = staged;
    if (
      !item ||
      item.expires < Date.now() ||
      item.ref !== command.fileRef ||
      item.tabId !== tab.id ||
      !tab.url ||
      new URL(tab.url).origin !== item.origin
    )
      throw Error('Choose a file for this tab in the Flash panel.');
    if (!(await checkPermission(tab.url, 'interact'))) throw Error('Interaction is disabled on this site.');
    signal?.throwIfAborted();
    clearFile();
    return content(tab.id, {
      type: 'attachFile',
      file: item.file,
      selector: command.selector,
      token: item.token,
      origin: item.origin,
    });
  });
}

export async function download(tab: BrowserTabSummary, raw: string) {
  const url = safeUrl(raw);
  if (
    !url ||
    !tab.url ||
    new URL(url).origin !== new URL(tab.url).origin ||
    new URL(url).username ||
    new URL(url).password
  )
    throw Error('Use a file URL on the current site.');
  if (!(await checkPermission(tab.url, 'download'))) throw Error('Enable downloads for this site in Sites.');
  const downloadId = await chrome.downloads.download({ url, conflictAction: 'uniquify', saveAs: false });
  return { downloadId, untrusted: true };
}

export async function search(
  kind: 'history/search' | 'bookmarks/search',
  query: string,
  settings: BridgeSettings,
) {
  const text = query.trim();
  if (!text) throw Error('Enter a specific search query.');
  if (
    !settings.allowPageInspection ||
    !(kind === 'history/search' ? settings.allowHistory : settings.allowBookmarks)
  )
    throw Error('Enable this browser data source in Settings first.');
  const results =
    kind === 'history/search'
      ? await chrome.history.search({ text, startTime: Date.now() - 7 * 86400000, maxResults: 20 })
      : (await chrome.bookmarks.search({ query: text })).slice(0, 20);
  const items = [];
  for (const item of results) {
    if (!item.url || !safeUrl(item.url) || !(await checkPermission(item.url, 'inspect'))) continue;
    items.push({ title: item.title?.slice(0, 180), url: stripUrl(item.url) });
  }
  return { items, untrusted: true };
}

export async function bookmark(tab: BrowserTabSummary) {
  const current = await chrome.tabs.get(tab.id);
  if (!current.url || stripUrl(current.url) !== tab.url || !(await checkPermission(tab.url, 'interact')))
    throw Error('Target page changed or interaction is disabled.');
  const mark = await chrome.bookmarks.create({ title: current.title, url: current.url });
  return { id: mark.id, untrusted: true };
}
