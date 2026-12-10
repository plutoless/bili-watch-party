export const apiOrigin = document.querySelector<HTMLMetaElement>('meta[name="watch-api-origin"]')?.content ?? '';
const requestFailed = '请求失败，请稍后重试。';
export const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

class RequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export function statusOf(error: unknown) {
  return error instanceof RequestError ? error.status : undefined;
}

export function messageOf(error: unknown) {
  return error instanceof Error ? error.message : requestFailed;
}

export async function requestHeaders(path: string, body?: object, cancellation?: AbortSignal) {
  try {
    const deadline = AbortSignal.timeout(12_000);
    return await fetch(apiOrigin + path, {
      credentials: 'include',
      ...(body !== undefined && {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      }),
      signal: cancellation ? AbortSignal.any([cancellation, deadline]) : deadline,
    });
  } catch {
    throw new Error('暂时无法连接服务，请检查网络后重试。');
  }
}

async function requireSuccess(response: Response) {
  if (!response.ok) {
    const payload: { error?: { message?: unknown } } | null = await response.json().catch(() => null);
    const message = payload?.error?.message;
    throw new RequestError(typeof message === 'string' && message ? message : requestFailed, response.status);
  }
  return response;
}

async function request(path: string, body?: object, cancellation?: AbortSignal) {
  return requireSuccess(await requestHeaders(path, body, cancellation));
}

export async function readJson<T>(response: Response): Promise<T> {
  return (await requireSuccess(response)).json();
}

export async function requestJson<T>(path: string, body?: object, signal?: AbortSignal): Promise<T> {
  return readJson(await requestHeaders(path, body, signal));
}

export async function hasSession(signal: AbortSignal) {
  try {
    const fragment = location.hash;
    const enrollment = new URLSearchParams(fragment.slice(1)).get('host-enrollment');
    if (enrollment !== null) {
      try {
        await request('/api/session', { enrollment }, signal);
      } catch (error) {
        if (statusOf(error) !== 401) throw error;
      }
      if (location.hash === fragment) history.replaceState(history.state, '', location.pathname + location.search);
    }
    await request('/api/session', undefined, signal);
    return true;
  } catch (error) {
    if (statusOf(error) === 401) return false;
    throw error;
  }
}

export type ViewingRequest = { url: string; requestId: string };

export async function createRoom(draft: ViewingRequest) {
  const room = await requestJson<{ id?: unknown } | null>('/api/paired-rooms', draft);
  if (typeof room?.id !== 'string' || !uuidPattern.test(room.id)) throw new Error(requestFailed);
  return room.id;
}
