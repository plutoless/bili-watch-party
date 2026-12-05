const apiOrigin = document.querySelector<HTMLMetaElement>('meta[name="watch-api-origin"]')?.content ?? '';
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

async function request(path: string, body?: object, cancellation?: AbortSignal) {
  let response: Response;
  try {
    const deadline = AbortSignal.timeout(12_000);
    response = await fetch(apiOrigin + path, {
      credentials: 'include',
      ...(body !== undefined && {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      }),
      signal: cancellation ? AbortSignal.any([cancellation, deadline]) : deadline,
    });
  } catch {
    throw new Error('暂时无法连接服务，请检查网络后重试。');
  }
  if (!response.ok) {
    const payload: { error?: { message?: unknown } } | null = await response.json().catch(() => null);
    const message = payload?.error?.message;
    throw new RequestError(typeof message === 'string' && message ? message : requestFailed, response.status);
  }
  return response;
}

export async function hasSession(signal: AbortSignal) {
  try {
    await request('/api/session', undefined, signal);
    return true;
  } catch (error) {
    if (statusOf(error) === 401) return false;
    throw error;
  }
}

export async function signIn(password: string) {
  await request('/api/session', { password });
}

export type ViewingRequest = { url: string; requestId: string };

export async function createRoom(draft: ViewingRequest) {
  const response = await request('/api/paired-rooms', draft);
  const room: { id?: unknown } | null = await response.json();
  if (typeof room?.id !== 'string' || !uuidPattern.test(room.id)) throw new Error(requestFailed);
  return room.id;
}
