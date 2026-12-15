import type { RoomWorkflow } from '../web/src/room-workflow';

export const startRoom: RoomWorkflow['startRoom'];
export const performRoomAction: RoomWorkflow['performRoomAction'];

export function formatRoomTime(seconds: number): string;
