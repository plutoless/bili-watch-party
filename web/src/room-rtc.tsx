import { AgoraRTCProvider, useConnectionState } from 'agora-rtc-react';
import type { IAgoraRTCClient } from 'agora-rtc-react';

export { default as AgoraRTC } from 'agora-rtc-react';

function ConnectionFeedback({ feedback }: { feedback: string }) {
  const connectionState = useConnectionState();
  return connectionState === 'CONNECTED' ? feedback : '正在重新连接…';
}

export function ReceiverFeedback({ client, feedback }: { client: IAgoraRTCClient; feedback: string }) {
  return (
    <AgoraRTCProvider client={client}>
      <ConnectionFeedback feedback={feedback} />
    </AgoraRTCProvider>
  );
}
