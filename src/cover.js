// Bilibili public artwork hosts. Use the same allowlist for metadata and img-src.
const hosts = ['i0.hdslb.com', 'i1.hdslb.com', 'i2.hdslb.com'];
export const coverSources = hosts.map(host => 'https://' + host).join(' ');

export function coverUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return;
  const url = URL.parse(value.startsWith('//') ? 'https:' + value : value);
  if (!url || !['http:', 'https:'].includes(url.protocol) || !hosts.includes(url.hostname) ||
      url.port || url.username || url.password || url.search || url.hash ||
      !/^\/bfs\/(?:archive|storyff)\/[a-zA-Z0-9_/-]+\.(?:jpe?g|png|webp)$/i.test(url.pathname)) return;
  return 'https://' + url.hostname + url.pathname;
}
