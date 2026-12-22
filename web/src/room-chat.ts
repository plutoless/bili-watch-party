import { useEffect, useRef, useState } from 'react';

type Draft = { text: string; clientId: string };
type Message = Draft & { id: number; role: 'host' | 'guest' };
type Page = { messages: Message[]; older: boolean; newer: boolean };
export type ConversationPort = {
  exchange(action: 'chat', fields: object): Promise<Page>;
  exchange(action: 'live', fields: object): Promise<unknown>;
  filmVolume(value: number): void;
};

export function useChat(port: ConversationPort) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [older, setOlder] = useState(false);
  const [failed, setFailed] = useState<Draft[]>([]);
  const [offline, setOffline] = useState(false);
  const [recent, setRecent] = useState<Message[]>([]);
  const [unread, setUnread] = useState(false);
  const catchingUp = useRef(true);
  const lastSync = useRef(0);
  const cursor = useRef<number | undefined>(undefined);
  const history = useRef<Message[]>([]);
  const session = useRef<AbortController | null>(null);
  const timeouts = useRef(new Set<number>());

  async function exchange(fields: { before?: number; clientId?: string; text?: string } = {}) {
    const request = session.current;
    if (!request || request.signal.aborted) return;
    const after = fields.before ? undefined : cursor.current;
    try {
      const page = await port.exchange('chat', { after, ...fields });
      if (request.signal.aborted) return;
      setOffline(false);
      const initial = cursor.current === undefined;
      if (initial || fields.before) setOlder(page.older);
      const latest = cursor.current ?? 0;
      const arrivals = page.messages.filter(m => m.id > latest);
      cursor.current = arrivals.at(-1)?.id ?? latest;
      if (page.messages.length) {
        const merged = new Map(history.current.map(m => [m.id, m]));
        for (const m of page.messages) merged.set(m.id, m);
        history.current = [...merged.values()].sort((a,b) => a.id - b.id);
        setMessages(history.current);
        setFailed(old => old.filter(d => !page.messages.some(m => m.clientId === d.clientId)));
      }
      const now = performance.now();
      const live = !catchingUp.current && !page.newer && now - lastSync.current < 3500;
      if (!fields.before) lastSync.current = now;
      if (!fields.before) catchingUp.current = page.newer;
      if (!initial && after !== undefined && arrivals.length && live) {
        setRecent(old => [...old, ...arrivals].slice(-3));
        setUnread(true);
        const through = arrivals.at(-1)!.id;
        const timer = window.setTimeout(() => {
          timeouts.current.delete(timer);
          setRecent(old => old.filter(m => m.id > through));
        }, 5400);
        timeouts.current.add(timer);
      }
      if (page.newer) void exchange();
    } catch {
      if (request.signal.aborted) return;
      if (fields.clientId && fields.text) {
        const draft = { clientId: fields.clientId, text: fields.text };
        if (!history.current.some(m => m.clientId === draft.clientId)) {
          setFailed(old => [...old.filter(d => d.clientId !== draft.clientId), draft]);
        }
      } else {
        catchingUp.current = true;
        setOffline(true);
      }
    }
  }
  const poll = useRef(exchange);
  useEffect(() => { poll.current = exchange; });
  useEffect(() => {
    const request = session.current = new AbortController();
    const pending = timeouts.current;
    let timer: number;
    async function refresh() {
      await poll.current();
      if (!request.signal.aborted) timer = window.setTimeout(refresh, 850);
    }
    void refresh();
    return () => {
      request.abort();
      clearTimeout(timer);
      for (const timeout of pending) clearTimeout(timeout);
      pending.clear();
    };
  }, [port]);
  return { messages, older, failed, offline, recent, unread, setUnread,
    send: (draft: Draft) => exchange(draft), previous: () => exchange({ before: messages[0]?.id }) };
}
