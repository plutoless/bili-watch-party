// Execute only on the trusted signer, from the directory containing agora-token.
// The launcher supplies a random channel plus UID via stdin. No data privilege.
const { AccessToken2, ServiceRtc } = require('agora-token/src/AccessToken2');
const { readFileSync } = require('node:fs');
const { channel, uid } = JSON.parse(readFileSync(0, 'utf8'));
if (!/^bwp-trial-[0-9a-f]{32}$/.test(channel) || !Number.isSafeInteger(uid) || uid < 1 || uid > 0xfffffffa) {
  throw Error('Invalid trial');
}
const { AGORA_APP_ID: app, AGORA_APP_CERTIFICATE: certificate } = process.env;
const issued = Math.floor(Date.now() / 1000), ttl = 300;
function issue(id) {
  const rtc = new ServiceRtc(channel, id);
  rtc.add_privilege(ServiceRtc.kPrivilegeJoinChannel, ttl);
  if (id === uid) {
    rtc.add_privilege(ServiceRtc.kPrivilegePublishAudioStream, ttl);
    rtc.add_privilege(ServiceRtc.kPrivilegePublishVideoStream, ttl);
  }
  const token = new AccessToken2(app, certificate, issued, ttl);
  token.add_service(rtc);
  return { app, channel, uid: id, token: token.build(), ...(id !== uid && { publisher: uid }) };
}
process.stdout.write(JSON.stringify({ grant: issue(uid), audience: [1,2,3,4].map(i => issue(uid+i)),
  expiresAt: (issued + ttl) * 1000 }));
