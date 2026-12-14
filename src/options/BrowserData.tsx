import { useState } from 'react';
import type { BridgeSettings } from '../shared/protocol';

export function BrowserData({
  settings,
  patch,
}: {
  settings: BridgeSettings;
  patch: (value: Partial<BridgeSettings>) => void;
}) {
  const [error, setError] = useState('');
  async function change(kind: 'history' | 'bookmarks', enabled: boolean) {
    try {
      if (enabled && !(await chrome.permissions.request({ permissions: [kind] })))
        throw Error('Chrome did not grant access.');
      if (!enabled) await chrome.permissions.remove({ permissions: [kind] });
      patch(kind === 'history' ? { allowHistory: enabled } : { allowBookmarks: enabled });
      setError('');
    } catch (reason) {
      setError(String(reason));
    }
  }
  return (
    <>
      <label className="setting-row toggle">
        Search or add bookmarks
        <input
          type="checkbox"
          checked={settings.allowBookmarks}
          onChange={(e) => void change('bookmarks', e.target.checked)}
        />
      </label>
      <label className="setting-row toggle">
        Search the last seven days of browsing history
        <input
          type="checkbox"
          checked={settings.allowHistory}
          onChange={(e) => void change('history', e.target.checked)}
        />
      </label>
      <p className="small">
        Search results can include private page titles and paths. Enabled searches run without additional prompts.
      </p>
      {error && (
        <div role="alert" className="error-text">
          {error}
        </div>
      )}
    </>
  );
}
