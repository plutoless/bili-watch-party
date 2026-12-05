// Bridge the document navigation while Pairing still runs in the legacy entry.
const returnKey = 'watch-party-pairing-return';
export const legacyPairingPage = '/index.html?manage=pairing';

export type PairingReturn = { source: string; error: string };

export function savePairingReturn(form: PairingReturn) {
  try {
    sessionStorage.setItem(returnKey, JSON.stringify(form));
  } catch {
    // Pairing remains usable when storage is blocked.
  }
}

export function takePairingReturn(): PairingReturn | null {
  try {
    const saved = sessionStorage.getItem(returnKey);
    sessionStorage.removeItem(returnKey);
    const form: { source?: unknown; error?: unknown } | null = JSON.parse(saved ?? 'null');
    if (typeof form?.source === 'string' && typeof form.error === 'string') {
      return { source: form.source, error: form.error };
    }
  } catch {
    // Ignore unavailable or invalid transient form state.
  }
  return null;
}
