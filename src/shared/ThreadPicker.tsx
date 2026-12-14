import { useEffect, useState } from 'react';
import { sendCommand } from './extension-client';

export function ThreadPicker({ value, select }: { value: string; select: (id: string) => void }) {
  const [threads, setThreads] = useState<{ id: string; label: string }[]>([]);
  const [workspaces, setWorkspaces] = useState<typeof threads>();
  async function create(workspaceId?: string) {
    try {
      if (!workspaceId) {
        const choices = await sendCommand<typeof threads>({ type: 'listWorkspaces' });
        if (!choices.length) throw Error('Open a project in Flash first.');
        setWorkspaces(choices);
      } else {
        const id = await sendCommand<string>({ type: 'newThread', workspaceId });
        setThreads((rows) => [{ id, label: 'New thread' }, ...rows]);
        select(id);
        setWorkspaces(undefined);
      }
      setError('');
    } catch (reason) {
      setError(String(reason));
    }
  }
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
        <button
          type="button"
          className="btn ghost"
          aria-label="New thread"
          onClick={() => (workspaces ? setWorkspaces(undefined) : void create())}
        >
          {workspaces ? 'Cancel' : '+ New'}
        </button>
        <button className="btn ghost" type="button" onClick={() => void refresh()} aria-label="Refresh threads">
          ↻
        </button>
      </div>
      {workspaces && (
        <div className="thread-picker">
          <select
            aria-label="Workspace for new thread"
            value=""
            onChange={(event) => void create(event.target.value)}
          >
            <option value="">Choose a project</option>
            {workspaces.map((row) => (
              <option value={row.id} key={row.id}>
                {row.label}
              </option>
            ))}
          </select>
        </div>
      )}
      {error && (
        <div role="alert" className="error-text">
          {error}
        </div>
      )}
    </>
  );
}
