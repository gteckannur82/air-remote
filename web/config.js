// Where the relay runs (Cloudflare Worker). Local dev pages use wrangler dev on port 8787.
window.AIR_REMOTE_CONFIG = {
  RELAY_URL: (location.hostname === 'localhost' || location.hostname === '127.0.0.1' || /^192\.168\.|^10\./.test(location.hostname))
    ? location.protocol + '//' + location.hostname + ':8787'
    : 'https://air-remote-relay.gteckannur82.workers.dev',
};
