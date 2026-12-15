import type { RoomPresentationPort, RoomWorkflow } from '../web/src/room-workflow';

export function startRoom(presentation: RoomPresentationPort): RoomWorkflow;
export function formatRoomTime(seconds: number): string;
