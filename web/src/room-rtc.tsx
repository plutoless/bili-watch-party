import AgoraRTC, { AgoraRTCProvider, useRTCClient } from 'agora-rtc-react';
import type { IAgoraRTCClient } from 'agora-rtc-react';
import { useLayoutEffect } from 'react';
import type { ReceiverSdk } from './room-workflow';

function SelectedClient({ select }: { select: (client: IAgoraRTCClient) => void }) {
  const client = useRTCClient();
  useLayoutEffect(() => { select(client); }, [client, select]);
  return null;
}

export function receiverSdk(provide: (client: IAgoraRTCClient) => IAgoraRTCClient): ReceiverSdk {
  return {
    disableLogUpload: () => AgoraRTC.disableLogUpload(),
    createClient: options => provide(AgoraRTC.createClient(options)),
  };
}

export function ReceiverProvider({ client, select }: {
  client: IAgoraRTCClient; select: (client: IAgoraRTCClient) => void;
}) {
  return (
    <AgoraRTCProvider client={client}>
      <SelectedClient select={select} />
    </AgoraRTCProvider>
  );
}
