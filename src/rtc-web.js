const edges = ['agora.io', 'rtnsvc.com', 'rtesvc.com', 'sd-rtn.com'];
const signaling = [...edges, 'agoralab.co'];

// Agora chooses the secure WebSocket port per edge. CSP cannot express a
// numeric port range, so scope the port wildcard to Web SDK edge hosts only.
export const rtcConnect = [
  ...signaling.flatMap(domain => [`https://${domain}`, `https://*.${domain}`,
    `wss://${domain}`, `wss://*.${domain}`]),
  ...edges.map(domain => `wss://*.edge.${domain}:*`),
].join(' ');
