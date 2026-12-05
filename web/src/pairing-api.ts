import { requestJson, uuidPattern } from './host-api';

type Pending = { state: 'pending'; requestId: string };
type Unpaired = { state: 'unpaired' };

export type HostPairing = Unpaired | Pending | { state: 'invited'; token: string } | { state: 'paired' };
export type GuestPairing = Unpaired | Pending | { state: 'paired'; roomId?: string | null };
export type PairingAction = { action: 'invite' | 'revoke' } | { action: 'approve'; requestId: string };

export function getPairing(signal: AbortSignal) {
  return requestJson<HostPairing>('/api/pairing', undefined, signal);
}

export function managePairing(action: PairingAction) {
  return requestJson<HostPairing>('/api/pairing', action);
}

const attemptKey = 'watch-party-pairing-attempt';

export function pairingAttempt(token: string) {
  let saved: { token?: unknown; attemptId?: unknown } | null = null;
  try {
    saved = JSON.parse(sessionStorage.getItem(attemptKey) ?? 'null');
  } catch {
    // Use a fresh attempt if tab storage is unavailable.
  }
  const attemptId = saved?.token === token && typeof saved.attemptId === 'string' && uuidPattern.test(saved.attemptId)
    ? saved.attemptId : crypto.randomUUID();
  const attempt = { token, attemptId };
  try {
    sessionStorage.setItem(attemptKey, JSON.stringify(attempt));
  } catch {
    // The current document can still redeem the link.
  }
  return attempt;
}

export function clearPairingAttempt() {
  try {
    sessionStorage.removeItem(attemptKey);
  } catch {
    // Storage may be unavailable.
  }
}
