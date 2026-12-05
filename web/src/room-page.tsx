import { useLayoutEffect, useRef, useState } from 'react';
import { RoomPresentation } from './room-presentation';
import type { RoomView } from './room-presentation';
import { loadRoomWorkflow } from './room-workflow';
import type { IAgoraRTCClient } from 'agora-rtc-react';

type ReceiverContext = {
  client: IAgoraRTCClient;
  Provider: typeof import('./room-rtc')['ReceiverProvider'];
};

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
    let showingCandidate = false;
    let mounted = true;
    function hide() {
      if (showingCandidate) {
        legacy.replaceChildren(...children);
        legacy.className = legacyClass;
      }
      legacy.hidden = false;
      header.hidden = false;
      showingCandidate = false;
    }

    const stop = workflow.startRoom({
      video: video.current,
      show(next) {
        if (!mounted) return;
        if (!showingCandidate) {
          legacy.replaceChildren(mount, player);
          legacy.className = '';
        }
        showingCandidate = true;
        legacy.hidden = false;
        header.hidden = true;
        setView(next);
      },
      hide,
      async loadSdk() {
        const { AgoraRTC, ReceiverProvider } = await import('./room-rtc');
        return {
          disableLogUpload: () => AgoraRTC.disableLogUpload(),
          createClient: options => AgoraRTC.createClient(options),
          onClient(client, selected) {
            if (selected && !mounted) return;
            // The receiver owns this client before we publish it to React.
            setContext(current => {
              if (selected) return { Provider: ReceiverProvider, client };
              return current?.client === client ? undefined : current;
            });
          },
        };
      },
    });
    return () => {
      mounted = false;
      stop();
      hide();
    };
  }, [workflow, legacy, player, header, mount]);

  return (
    <>
      <RoomPresentation view={view} videoRef={video} onAction={workflow.performRoomAction} />
      {context && <context.Provider client={context.client} />}
    </>
  );
}
