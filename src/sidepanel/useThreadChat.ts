import { useState, useEffect } from 'react';
import type { ChatMessage } from '../shared/protocol';
import { sendCommand } from '../shared/extension-client';

export function useThreadChat(threadId: string, messages: ChatMessage[], connected: boolean) {
  const [snapshot, setSnapshot] = useState<{ id: string; history: ChatMessage[]; since: number }>();
  useEffect(() => {
    if (!threadId || !connected) {
      setSnapshot(undefined);
      return;
    }
    let active = true;
    const since = Date.now();
    void sendCommand<ChatMessage[]>({ type: 'readThread', threadId })
      .then((history) => {
        if (active) setSnapshot({ id: threadId, history, since });
      })
      .catch(() => {
        if (active) setSnapshot(undefined);
      });
    return () => {
      active = false;
    };
  }, [threadId, connected]);
  const current = messages.filter((message) => message.threadId === threadId || !message.threadId);
  if (snapshot?.id !== threadId || !snapshot.history.length) return current;
  return [...snapshot.history, ...current.filter((message) => message.createdAt >= snapshot.since)];
}
