import type { ChatMessage } from '../shared/protocol';
import { createId } from '../shared/utils';

type Thread = { id: string; name?: string; preview?: string };
type Pending = { resolve: (value: unknown) => void; reject: (reason: Error) => void };

// RPC responses and thread notifications share the authenticated browser socket.
export class Threads {
  private pending = new Map<string, Pending>();
  private subscribed = new Set<string>();

  constructor(
    private socket: WebSocket,
    private reply: (id: string, text: string) => void,
  ) {}

  private async request<T>(method: string, params: unknown): Promise<T> {
    const id = createId('rpc');
    const pending = new Promise<unknown>((resolve, reject) => this.pending.set(id, { resolve, reject }));
    const timer = setTimeout(() => this.pending.get(id)?.reject(new Error('Roder did not respond')), 15000);
    try {
      this.socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      return (await pending) as T;
    } finally {
      clearTimeout(timer);
      this.pending.delete(id);
    }
  }

  close() {
    for (const item of this.pending.values()) item.reject(new Error('Disconnected from Roder'));
    this.pending.clear();
    this.subscribed.clear();
  }

  handle(raw: string) {
    let frame;
    try {
      frame = JSON.parse(raw);
    } catch {
      return false;
    }
    if (frame?.jsonrpc !== '2.0') return false;
    const pending = this.pending.get(frame.id);
    if (pending) {
      if (frame.error) pending.reject(new Error(frame.error.message));
      else pending.resolve(frame.result);
    } else if (frame.method === 'item/completed') {
      const id = frame.params?.threadId;
      const item = frame.params?.event?.item;
      if (this.subscribed.has(id) && item?.type === 'agentMessage' && typeof item.text === 'string')
        this.reply(id, item.text);
    }
    return true;
  }

  async workspaces() {
    const result = await this.request<{ workspaces: { id: string; name: string }[] }>('workspace/list', {});
    return result.workspaces.map(({ id, name }) => ({ id, label: name || id }));
  }

  async start(workspaceId: string) {
    const result = await this.request<{ thread: Thread }>('thread/start', { workspaceId });
    return result.thread.id;
  }

  async read(threadId: string) {
    this.subscribed.add(threadId);
    type Item = { type: string; id: string; text?: string };
    const result = await this.request<{ thread?: { turns?: { items: Item[]; startedAt?: number }[] } }>(
      'thread/read',
      { threadId, includeTurns: true },
    );
    const messages: ChatMessage[] = [];
    for (const turn of result.thread?.turns?.slice(-50) ?? []) {
      for (const item of turn.items) {
        if (!item.text || !['userMessage', 'agentMessage'].includes(item.type)) continue;
        messages.push({
          id: item.id,
          threadId,
          text: item.text.slice(0, 32000),
          author: item.type === 'agentMessage' ? 'agent' : 'user',
          createdAt: turn.startedAt ? turn.startedAt * 1000 : 0,
        });
      }
    }
    return messages.slice(-100);
  }

  async list() {
    const result = await this.request<{ data: Thread[] }>('thread/list', { limit: 50 });
    return result.data.map((thread) => ({
      id: thread.id,
      label: (thread.name || thread.preview || thread.id).slice(0, 100),
    }));
  }

  async send(threadId: string, text: string) {
    if (!threadId || !text.trim()) throw new Error('Choose a Flash thread and enter a message.');
    this.subscribed.add(threadId);
    await this.request('turn/start', { threadId, input: [{ type: 'text', text }] });
  }
}
