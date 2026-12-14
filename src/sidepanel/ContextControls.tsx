import { Paperclip } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { sendCommand } from '../shared/extension-client';

export function usePageDraft(connected: boolean, insert: (text: string) => void) {
  const latest = useRef(insert);
  latest.current = insert;
  useEffect(() => {
    if (!connected) return;
    const read = async () => {
      const draft = await sendCommand<string | undefined>({ type: 'takeContext' });
      if (draft) latest.current(draft);
    };
    const listener = (message: { type: string }) => {
      if (message.type === 'draftReady') void read();
    };
    chrome.runtime.onMessage.addListener(listener);
    void read();
    return () => chrome.runtime.onMessage.removeListener(listener);
  }, [connected]);
}

export function StageFile({
  tabId,
  insert,
  fail,
}: {
  tabId: number;
  insert: (s: string) => void;
  fail: (error: string) => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  async function choose(file: File) {
    setBusy(true);
    try {
      if (file.size > 10 * 1024 * 1024) throw Error('Choose a file up to 10 MiB.');
      const data = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',')[1]);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      });
      const ref = await sendCommand<string>({
        type: 'stageFile',
        tabId,
        file: { name: file.name, type: file.type, data },
      });
      insert('@Chrome (tabId ' + tabId + ') attach staged file using chrome_upload with fileRef ' + ref + ' ');
      fail('');
    } catch (error) {
      fail(String(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <input
        hidden
        ref={picker}
        type="file"
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) void choose(file);
          event.target.value = '';
        }}
      />
      <button
        className="btn ghost"
        type="button"
        disabled={busy}
        onClick={() => picker.current?.click()}
        title="Choose one file to upload to this tab. Expires after 10 minutes."
        aria-label="Stage a file for this tab"
      >
        <Paperclip size={14} />
      </button>
    </>
  );
}
