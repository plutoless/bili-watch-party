import { useLayoutEffect, useRef, useState } from 'react';
import { RoomPresentation } from './room-presentation';
import type { RoomView } from './room-presentation';
import type { RoomWorkflow } from './room-workflow';
import { startRoom } from '../../public/app.js';
import type { IAgoraRTCClient } from 'agora-rtc-react';

type ReceiverContext = {
  client: IAgoraRTCClient;
  Feedback: typeof import('./room-rtc')['ReceiverFeedback'];
  sequence: number;
};

export function RoomPage() {
  const video = useRef<HTMLVideoElement>(null);
  const workflow = useRef<RoomWorkflow | null>(null);
  const receiverSequence = useRef(0);
  const [view, setView] = useState<RoomView>({ phase: 'loading' });
  const [context, setContext] = useState<ReceiverContext>();

  useLayoutEffect(() => {
    if (!video.current) throw new Error('Missing Room receiver video');
    let mounted = true;
    const room = startRoom({
      video: video.current,
      show(next) {
        if (!mounted) return;
        setView(next);
      },
      async loadSdk() {
        const { AgoraRTC, ReceiverFeedback } = await import('./room-rtc');
        return {
          disableLogUpload: () => AgoraRTC.disableLogUpload(),
          createClient: options => AgoraRTC.createClient(options),
          onClient(client, selected) {
            if (selected) {
              if (!mounted) return;
              // Keep hook state scoped to the exact adapter-owned client.
              setContext({ Feedback: ReceiverFeedback, client, sequence: ++receiverSequence.current });
            } else {
              setContext(current => current?.client === client ? undefined : current);
            }
          },
        };
      },
    });
    const changeLink = () => location.reload();
    window.addEventListener('hashchange', changeLink);
    workflow.current = room;
    return () => {
      window.removeEventListener('hashchange', changeLink);
      mounted = false;
      workflow.current = null;
      room.dispose();
    };
  }, []);

  const receiverFeedback = context && view.phase === 'viewing' && view.hasVideo && !view.actions.allow
    ? <context.Feedback key={context.sequence} client={context.client} feedback={view.feedback} />
    : undefined;
  return <RoomPresentation view={view} videoRef={video} onAction={(action, position) => workflow.current?.performRoomAction(action, position)}
    receiverFeedback={receiverFeedback} />;
}
