// Local sign-in: a PIN (stored only as a salted PBKDF2 hash) plus the phone's fingerprint / face unlock.
import { Native, account, setAccount, load, save } from './store.js';

const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

async function derive(pin, saltHex) {
  const key = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveBits']);
  const salt = new Uint8Array(saltHex.match(/../g).map((h) => parseInt(h, 16)));
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 150000 }, key, 256));
}

export async function createAccount({ name, pin, bio }) {
  const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
  setAccount({ name, salt, hash: await derive(pin, salt), bio: !!bio, autoLock: 60, created: Date.now() });
}

export async function changePin(pin) {
  const a = account();
  const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
  setAccount({ ...a, salt, hash: await derive(pin, salt) });
}

// Wrong-PIN throttling survives app restarts.
export function lockoutLeft() {
  const until = load('lockUntil', 0);
  return Math.max(0, Math.ceil((until - Date.now()) / 1000));
}

export async function checkPin(pin) {
  const a = account();
  if (!a || lockoutLeft()) return false;
  const ok = (await derive(pin, a.salt)) === a.hash;
  if (ok) { save('fails', 0); return true; }
  const fails = load('fails', 0) + 1;
  save('fails', fails);
  if (fails >= 5) save('lockUntil', Date.now() + 30000 * Math.pow(2, Math.min(fails - 5, 5)));
  return false;
}

/** "ok", "none_enrolled" or "unsupported". */
export function biometricStatus() {
  try { return Native ? Native.biometricStatus() : 'unsupported'; } catch { return 'unsupported'; }
}

/** Shows the phone's fingerprint / face sheet. Resolves { ok, code, message }. */
export function biometricUnlock(title = 'Unlock Jarvis', subtitle = 'Use your fingerprint or face') {
  return new Promise((resolve) => {
    if (!Native || biometricStatus() !== 'ok') return resolve({ ok: false, code: -1 });
    window.jarvisAuthResult = (r) => { window.jarvisAuthResult = null; resolve(r || { ok: false }); };
    Native.authenticate(title, subtitle);
  });
}

export function eraseEverything() {
  for (const k of Object.keys(localStorage)) if (k.startsWith('jarvis.')) localStorage.removeItem(k);
}
