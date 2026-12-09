// Where the Socket.IO relay runs. Updated after the Render deploy.
window.AIR_REMOTE_CONFIG = {
  RELAY_URL: (location.hostname === 'localhost' || location.hostname === '127.0.0.1' || /^192\.168\./.test(location.hostname))
    ? location.protocol + '//' + location.hostname + ':3000'
    : 'https://air-remote-relay.onrender.com',
};
