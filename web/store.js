// Shared storage: settings, the local account, and the Android bridge.
export const Native = window.Android || null; // bridge from MainActivity (absent in a plain browser)

export function load(key, fallback) {
  try { const v = localStorage.getItem('jarvis.' + key); return v == null ? fallback : JSON.parse(v); }
  catch { return fallback; }
}
export function save(key, value) {
  try {
    if (value === undefined) localStorage.removeItem('jarvis.' + key);
    else localStorage.setItem('jarvis.' + key, JSON.stringify(value));
  } catch {}
}

const DEFAULTS = {
  apiKey: '', claudeModel: 'claude-opus-5-5', localModel: 'fast',
  mode: 'auto', wifiOnly: true, speak: false, name: '',
};
export const settings = Object.assign({}, DEFAULTS, load('settings', {}));
export const saveSettings = () => save('settings', settings);

// Account: { name, salt, hash, bio, autoLock (seconds), created }
let acct = load('account', null);
export const account = () => acct;
export function setAccount(a) { acct = a; save('account', a || undefined); }
