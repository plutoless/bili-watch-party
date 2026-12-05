import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { readJson, requestHeaders, statusOf } from './host-api';

type EntryContract<T> = {
  endpoint: string;
  redeem: (token: string) => object;
  consumed?: () => void;
  accepted?: (result: T) => void;
  polls: (result: T) => boolean;
  terminalStatus: number;
  retryDelay: number;
};

class EntryTransport {
  private hash = location.hash;
  private retired = false;
  private postHeaders?: Promise<Response>;

  restart(force = false) {
    if (!force && !this.retired && this.hash === location.hash) return false;
    this.hash = location.hash;
    this.retired = false;
    return true;
  }

  async read<T>({ endpoint, redeem, consumed, accepted }: EntryContract<T>, signal: AbortSignal) {
    const hash = this.hash;
    const requireCurrent = () => {
      signal.throwIfAborted();
      if (hash === location.hash) return;
      this.retired = true;
      throw new DOMException('The entry fragment changed.', 'AbortError');
    };

    // A superseded redemption may already have issued a cookie. Let its headers
    // settle, within the request deadline, before sending the next entry request.
    await this.postHeaders?.catch(() => {});
    requireCurrent();
    const token = hash.slice(1);
    const controller = new AbortController();
    const headers = requestHeaders(endpoint, token ? redeem(token) : undefined, token ? controller.signal : signal);
    if (token) this.postHeaders = headers;
    const cancelBody = () => controller.abort();
    try {
      const response = await headers.finally(() => {
        if (this.postHeaders === headers) this.postHeaders = undefined;
      });
      requireCurrent();
      signal.addEventListener('abort', cancelBody, { once: true });
      const result = await readJson<T>(response);
      requireCurrent();
      if (token) {
        history.replaceState(history.state, '', location.pathname);
        this.hash = location.hash;
        consumed?.();
      }
      accepted?.(result);
      return result;
    } catch (error) {
      requireCurrent();
      throw error;
    } finally {
      cancelBody();
      signal.removeEventListener('abort', cancelBody);
    }
  }
}

export function useGuestEntry<T>(contract: EntryContract<T>) {
  const key = useMemo(() => ['guest-entry', contract.endpoint], [contract.endpoint]);
  const [transport] = useState(() => new EntryTransport());
  const client = useQueryClient();
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => transport.read(contract, signal),
    gcTime: 0,
    retry: false,
    refetchInterval: ({ state }) => state.error
      ? (statusOf(state.error) === contract.terminalStatus ? false : contract.retryDelay)
      : (state.data && contract.polls(state.data) ? 1500 : false),
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    networkMode: 'always',
  });

  useEffect(() => {
    function refresh(force = false) {
      if (!transport.restart(force)) return;
      void client.cancelQueries({ queryKey: key });
      void client.refetchQueries({ queryKey: key });
    }
    const hashChanged = () => refresh();
    const restore = (event: PageTransitionEvent) => { if (event.persisted) refresh(true); };
    window.addEventListener('hashchange', hashChanged);
    window.addEventListener('pageshow', restore);
    hashChanged();
    return () => {
      window.removeEventListener('hashchange', hashChanged);
      window.removeEventListener('pageshow', restore);
    };
  }, [client, key, transport]);

  return query;
}
