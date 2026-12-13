// Hosts the background service worker may fetch on the page's behalf (signed file links on
// OpenAI's own CDNs that the page cannot read because of CORS). Requests are sent without
// credentials; anything else is refused.

const ALLOWED_HOSTS = [
  /^([a-z0-9-]+\.)*oaiusercontent\.com$/i,
  /^([a-z0-9-]+\.)*oaistatic\.com$/i,
  /^cdn\.openai\.com$/i,
  /^chatgpt\.com$/i,
  /^chat\.openai\.com$/i,
];

export function isAllowedFetchUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return false;
    return ALLOWED_HOSTS.some(re => re.test(u.hostname));
  } catch { return false; }
}
