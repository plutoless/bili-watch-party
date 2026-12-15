const signaling = ['agora.io', 'agoralab.co', 'rtnsvc.com', 'rtesvc.com', 'sd-rtn.com'];

export const rtcConnect = signaling.flatMap(domain => [`https://${domain}`, `https://*.${domain}`,
  `wss://${domain}`, `wss://*.${domain}`]).join(' ');
