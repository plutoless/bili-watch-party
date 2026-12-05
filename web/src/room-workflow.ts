import type { IAgoraRTC, IAgoraRTCClient } from 'agora-rtc-react';
import type { RoomAction, RoomView } from './room-presentation';

type ReceiverSdk = Pick<IAgoraRTC, 'createClient' | 'disableLogUpload'> & {
  onClient(client: IAgoraRTCClient, selected: boolean): void;
};

type RoomPresentationPort = {
  video: HTMLVideoElement;
  show(view: RoomView): void;
  hide(): void;
  loadSdk(): Promise<ReceiverSdk>;
};

export type RoomWorkflow = {
  startRoom(presentation: RoomPresentationPort): () => void;
  performRoomAction(action: RoomAction, position?: number): void;
  startLegacyApp(): void;
};

export async function loadRoomWorkflow(): Promise<RoomWorkflow> {
  return import('../../public/app.js');
}
