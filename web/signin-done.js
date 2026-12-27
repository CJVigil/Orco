// The end of a sign-in started in a hidden frame or a popup (#157): hand the one-time code (or what
// went wrong) to the Orco page that started it, on this same origin only, then close.
const params = new URLSearchParams(location.hash.slice(1));
history.replaceState(null, '', location.pathname);
const message = params.get('code') ? { type: 'orco-signin', code: params.get('code') } : { type: 'orco-signin-failed', reason: params.get('error') || 'provider' };
const target = window.opener && window.opener !== window ? window.opener : window.parent !== window ? window.parent : null;
if (target) {
  target.postMessage(message, location.origin);
  if (window.opener) window.close();
} else if (message.code) {
  // Opened on its own: sign in here.
  location.replace(`./#signin=${message.code}`);
}
