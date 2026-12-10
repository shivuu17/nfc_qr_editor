const isLocalHost =
  window.location.hostname === 'localhost' ||
  window.location.hostname === '127.0.0.1';

window.APP_CONFIG = {
  API_BASE_URL: isLocalHost ? '' : 'https://nfc-qr-editor.onrender.com'
};
