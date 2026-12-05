import { apiOrigin } from './host-api';

export type InvitationPlayback = {
  load: (url: string, publicMedia?: boolean) => void;
  stop: () => void;
};

type LegacyPlayerModule = {
  createPlayer(options: { apiOrigin: string; roomPath: string; role: 'visitor' }): InvitationPlayback;
  createPageFullscreen(): { exit: () => void };
};

export async function mountInvitation(roomPath: string) {
  const room = document.querySelector<HTMLElement>('#room');
  const player = room?.querySelector('#player');
  const hostTools = room?.querySelector('#host-tools');
  if (!room || !player || !hostTools) throw new Error('Missing invitation player markup');

  // Keep the released player DOM and controller while React owns admission and feedback.
  // The player also looks up the end-room button inside the hidden host tools.
  const mount = document.createElement('div');
  room.replaceChildren(mount, hostTools, player);
  document.querySelector<HTMLElement>('#startup')?.setAttribute('hidden', '');
  room.hidden = false;

  const legacyPlayer = '/player.js';
  const { createPlayer, createPageFullscreen } = await import(/* @vite-ignore */ legacyPlayer) as LegacyPlayerModule;
  const controller = createPlayer({ apiOrigin, roomPath, role: 'visitor' });
  let fullscreen: ReturnType<LegacyPlayerModule['createPageFullscreen']> | undefined;
  const playback: InvitationPlayback = {
    load(url, publicMedia) {
      fullscreen ??= createPageFullscreen();
      controller.load(url, publicMedia);
    },
    stop() {
      fullscreen?.exit();
      controller.stop();
    },
  };
  return { mount, playback };
}
