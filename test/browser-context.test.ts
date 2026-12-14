import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bookmark, download, search } from '../src/background/browser-context';
import { defaultSettings, storageKeys } from '../src/shared/protocol';

const tab = { id: 1, windowId: 1, active: true, title: 'Test', url: 'https://example.org/page' };
const results = [
  { title: 'Visible', url: 'https://example.org/page?private=a#fragment' },
  { title: 'Blocked', url: 'https://blocked.test/private' },
  { title: 'Internal', url: 'chrome://extensions/' },
];
const settings = { ...defaultSettings, allowHistory: true, allowBookmarks: true };
beforeEach(() => {
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async () => ({
          [storageKeys.permissions]: {
            'https://blocked.test': { perms: { inspect: false } },
            'https://example.org': { perms: { download: true } },
          },
        }),
      },
    },
    history: { search: vi.fn(async () => results) },
    bookmarks: { search: vi.fn(async () => results), create: vi.fn(async () => ({ id: 'mark' })) },
    tabs: { get: async () => tab },
    downloads: { download: vi.fn(async () => 7) },
  });
});
afterEach(() => vi.unstubAllGlobals());
for (const kind of ['history/search', 'bookmarks/search'] as const) {
  it(kind + ' respects disabled sources, site restrictions and URL redaction', async () => {
    await expect(search(kind, 'query', defaultSettings)).rejects.toThrow('Enable');
    await expect(search(kind, ' ', settings)).rejects.toThrow('specific');
    expect(await search(kind, 'query', settings)).toEqual({
      items: [{ title: 'Visible', url: tab.url }],
      untrusted: true,
    });
  });
}
it('downloads on permitted origins and refuses unrelated addresses', async () => {
  expect(await download(tab, 'https://example.org/file')).toEqual({ downloadId: 7, untrusted: true });
  await expect(download(tab, 'https://somewhere.else/file')).rejects.toThrow();
  expect(chrome.downloads.download).toHaveBeenCalledTimes(1);
});
it('bookmarks the intended page only', async () => {
  expect((await bookmark(tab)).id).toBe('mark');
  await expect(bookmark({ ...tab, url: 'https://example.org/changed' })).rejects.toThrow();
  expect(chrome.bookmarks.create).toHaveBeenCalledTimes(1);
});
