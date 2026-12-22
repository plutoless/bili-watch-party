import type { IAgoraRTC } from 'agora-rtc-react';
type Kind = 'audio' | 'video';
type Tracks = Partial<Record<Kind, MediaStreamTrack>>;
export type SharingState = Tracks & {
  remote: Tracks;
  pending: Partial<Record<Kind, object>>;
  status: string;
  error: string;
};
export function createSharing(options: {
  load(): Promise<IAgoraRTC>;
  exchange(fields: object): Promise<unknown>;
  change(state: SharingState): void;
}): { close(): void; sync(): Promise<void>; toggle(kind: Kind): Promise<void> };
