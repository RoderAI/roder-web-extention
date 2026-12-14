import { useEffect, useState } from 'react';
import { sendCommand } from './extension-client';

export function ThreadPicker({ value, select }: { value: string; select: (id: string) => void }) {
  const [threads, setThreads] = useState<{ id: string; label: string }[]>([]);
  const [error, setError] = useState('');
  async function refresh() {
    try {
      const rows = await sendCommand<typeof threads>({ type: 'listThreads' });
      setThreads(rows);
      if (value && !rows.some((row) => row.id === value)) select('');
      setError('');
    } catch (reason) {
      setError(String(reason));
    }
  }
  useEffect(() => {
    void refresh();
  }, []);
  return (
    <>
      <div className="thread-picker">
        <select aria-label="Flash thread" value={value} onChange={(e) => select(e.target.value)}>
          <option value="">Choose a Flash thread</option>
          {threads.map((thread) => (
            <option key={thread.id} value={thread.id}>
              {thread.label}
            </option>
          ))}
        </select>
        <button className="btn ghost" type="button" onClick={() => void refresh()} aria-label="Refresh threads">
          ↻
        </button>
      </div>
      {error && (
        <div role="alert" className="error-text">
          {error}
        </div>
      )}
    </>
  );
}
