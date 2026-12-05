import { useLayoutEffect, useRef, useState } from 'react';
import type { ComponentType } from 'react';
import { flushSync } from 'react-dom';
import { RoomPresentation } from './room-presentation';
import type { RoomView } from './room-presentation';
import { loadRoomWorkflow } from './room-workflow';
import type { IAgoraRTCClient } from 'agora-rtc-react';

type ProviderProps = { client: IAgoraRTCClient; select: (client: IAgoraRTCClient) => void };
type ReceiverContext = ProviderProps & { Provider: ComponentType<ProviderProps> };

export async function prepareRoomPage() {
  const legacy = document.querySelector<HTMLElement>('#room');
  const player = legacy?.querySelector('#player');
  const header = document.querySelector<HTMLElement>('#site-header');
  if (!legacy || !player || !header) throw new Error('Missing Room markup');
  const mount = document.createElement('div');
  return { workflow: await loadRoomWorkflow(), legacy, player, header, mount };
}

type RoomPageProps = Awaited<ReturnType<typeof prepareRoomPage>>;

export function RoomPage({ workflow, legacy, player, header, mount }: RoomPageProps) {
  const video = useRef<HTMLVideoElement>(null);
  const [view, setView] = useState<RoomView>({ phase: 'loading' });
  const [context, setContext] = useState<ReceiverContext>();

  useLayoutEffect(() => {
    if (!video.current) throw new Error('Missing Room receiver video');
    const children = [...legacy.childNodes];
    const legacyClass = legacy.className;
    let active = false;
    function hide() {
      if (active) {
        legacy.replaceChildren(...children);
        legacy.className = legacyClass;
      }
      legacy.hidden = false;
      header.hidden = false;
      active = false;
    }

    const stop = workflow.startRoom({
      video: video.current,
      show(next) {
        if (!active) {
          legacy.replaceChildren(mount, player);
          legacy.className = '';
        }
        active = true;
        legacy.hidden = false;
        header.hidden = true;
        setView(next);
      },
      hide,
      async loadSdk() {
        const { ReceiverProvider, receiverSdk } = await import('./room-rtc');
        return receiverSdk(client => {
          let selected: IAgoraRTCClient | undefined;
          // Join needs the selected provider client synchronously. The receiver
          // calls this from its async attach, after checking for invalidation.
          flushSync(() => setContext({ Provider: ReceiverProvider, client, select: value => { selected = value; } }));
          if (selected !== client) throw new Error('Unexpected Room RTC client');
          return selected;
        });
      },
    });
    return () => {
      stop();
      hide();
    };
  }, [workflow, legacy, player, header, mount]);

  return (
    <>
      <RoomPresentation view={view} videoRef={video} onAction={workflow.performRoomAction} />
      {context && <context.Provider client={context.client} select={context.select} />}
    </>
  );
}
