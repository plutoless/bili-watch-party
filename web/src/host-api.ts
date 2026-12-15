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

export type ViewingRequest = { url: string; requestId: string };

export async function createRoom(draft: ViewingRequest) {
  let response: Response;
  try {
    response = await fetch(apiOrigin + '/api/rooms', {
      method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(draft), signal: AbortSignal.timeout(12_000),
    });
  } catch {
    throw new Error('暂时无法连接服务，请检查网络后重试。');
  }
  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    const message = payload?.error?.message;
    throw new RequestError(typeof message === 'string' && message ? message : requestFailed, response.status);
  }
  const room = await response.json();
  if (!room || !uuidPattern.test(room.id) || typeof room.managementLink !== 'string') throw new Error(requestFailed);
  const [path, token] = room.managementLink.split('#');
  if (path !== '/rooms/' + room.id || !/^[\w-]{43}$/.test(token) || room.managementLink !== path + '#' + token) {
    throw new Error(requestFailed);
  }
  return room.managementLink as string;
}
