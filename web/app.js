// Jarvis v2 UI: welcome, sign-up, lock, dashboard, chat, voice and settings.
import { Native, settings, saveSettings, account, setAccount } from './store.js';
import {
  LOCAL_MODELS, CLAUDE_MODELS, mem, chat, local, loadLocal, unloadLocal, currentLocalModel,
  hasLocalFile, online, cloudAvailable, answer, claudeClient, friendlyClaudeError, replyAsMe,
} from './brain.js';
import { createAccount, changePin, checkPin, lockoutLeft, biometricStatus, biometricUnlock, eraseEverything } from './auth.js';
import { createVoice, speak, stopSpeaking } from './voice.js';
import { clone, readExport, readBytes, parseChat, samplesFor, learnStyle } from './clone.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- Views ----------
const VIEWS = ['landing', 'signup', 'lock', 'home', 'chat', 'voice', 'settings', 'clone'];
let current = null, previous = 'home';
function show(name) {
  if (current && current !== 'voice' && current !== 'lock' && current !== name) previous = current;
  for (const v of VIEWS) $('#v-' + v).hidden = v !== name;
  current = name;
  if (name === 'home') renderHome();
  if (name === 'chat') { renderChat(); setTimeout(scrollDown, 0); }
  if (name === 'settings') openSettings();
  if (name === 'clone') renderClone();
}

// Android back button
window.jarvisBack = () => {
  if (!$('#dialog').hidden) { closeDialog(); return 'handled'; }
  if (current === 'voice') { closeVoice(); return 'handled'; }
  if (current === 'chat' || current === 'settings' || current === 'clone') { show('home'); return 'handled'; }
  if (current === 'signup') { show('landing'); return 'handled'; }
  return 'none';
};

let toastTimer;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), 4500);
}

// ---------- Dialog ----------
let dialogCancel = null;
function dialog({ title, body = '', field, actions }) {
  return new Promise((resolve) => {
    $('#dlgT').textContent = title;
    $('#dlgB').textContent = body;
    $('#dlgE').textContent = '';
    const f = $('#dlgF'); f.innerHTML = '';
    let input = null;
    if (field) {
      input = document.createElement('input');
      Object.assign(input, { type: 'password', inputMode: 'numeric', maxLength: 6, placeholder: field });
      input.style.marginTop = '14px';
      f.appendChild(input);
    }
    const a = $('#dlgA'); a.innerHTML = '';
    for (const act of actions) {
      const b = document.createElement('button');
      b.className = 'btn ' + (act.kind || '');
      b.textContent = act.label;
      b.onclick = async () => {
        if (act.check) { const err = await act.check(input?.value || ''); if (err) { $('#dlgE').textContent = err; return; } }
        dialogCancel = null; $('#dialog').hidden = true;
        resolve({ value: act.value, input: input?.value || '' });
      };
      a.appendChild(b);
    }
    dialogCancel = () => resolve({ value: null });
    $('#dialog').hidden = false;
    if (input) setTimeout(() => input.focus(), 50);
  });
}
function closeDialog() { $('#dialog').hidden = true; if (dialogCancel) { const c = dialogCancel; dialogCancel = null; c(); } }
$('#dialog').addEventListener('click', (e) => { if (e.target.id === 'dialog') closeDialog(); });

// ---------- Welcome & sign-up ----------
$('#goSignup').onclick = () => { show('signup'); setupSignupBio(); setTimeout(() => $('#suName').focus(), 50); };
$('#signupBack').onclick = () => show('landing');

function setupSignupBio() {
  const st = biometricStatus();
  const sw = $('#suBio');
  sw.disabled = st !== 'ok';
  sw.checked = st === 'ok';
  $('#suBioNote').textContent = st === 'ok' ? 'Uses the fingerprint or face already set up on your phone.'
    : st === 'none_enrolled' ? 'Add a fingerprint or face in your phone\'s Settings > Security first, then turn this on in Jarvis settings.'
    : 'This phone doesn\'t offer fingerprint or face unlock to apps. Your PIN will keep Jarvis locked.';
}

$('#signupForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('#suName').value.trim(), pin = $('#suPin').value, pin2 = $('#suPin2').value;
  const err = (m) => { $('#suErr').textContent = m; };
  if (!name) return err('Tell me what to call you.');
  if (!/^\d{4,6}$/.test(pin)) return err('The PIN needs 4 to 6 numbers.');
  if (pin !== pin2) return err('The two PINs don\'t match. Try again.');
  err('');
  let bio = $('#suBio').checked;
  if (bio) {
    const r = await biometricUnlock('Turn on quick unlock', 'Confirm it\'s you');
    if (!r.ok) { bio = false; toast('Fingerprint/face not confirmed. You can turn it on later in Settings.'); }
  }
  $('#suGo').disabled = true;
  await createAccount({ name, pin, bio });
  setAccount({ ...account(), pinLen: pin.length });
  settings.name = name; saveSettings();
  $('#suGo').disabled = false;
  $('#suPin').value = $('#suPin2').value = '';
  unlocked = true;
  show('home');
  if (!settings.apiKey && !hasLocalFile()) toast('Next, set up a brain: tap "Phone brain" or "Claude" below.');
  else loadLocal();
});

// ---------- Lock screen ----------
let unlocked = false, pinEntry = '';
function buildKeypad() {
  const k = $('#keypad');
  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'bio', '0', 'del'];
  k.innerHTML = keys.map((x) => x === 'bio' ? '<button class="plain" data-k="bio" aria-label="Use fingerprint or face"><svg><use href="#i-finger"/></svg></button>'
    : x === 'del' ? '<button class="plain" data-k="del" aria-label="Delete"><svg><use href="#i-del"/></svg></button>'
    : `<button data-k="${x}">${x}</button>`).join('');
  k.onclick = (e) => {
    const b = e.target.closest('button'); if (!b) return;
    const key = b.dataset.k;
    if (key === 'bio') return tryBio();
    if (key === 'del') pinEntry = pinEntry.slice(0, -1);
    else if (pinEntry.length < 6) pinEntry += key;
    renderDots();
    if (pinEntry.length >= 4) tryPin();
  };
}
function renderDots() {
  const n = Math.max(account()?.pinLen || 4, pinEntry.length);
  $('#dots').innerHTML = Array.from({ length: n }, (_, i) => `<i class="${i < pinEntry.length ? 'on' : ''}"></i>`).join('');
}
let pinTimer;
function tryPin() {
  const len = account()?.pinLen;
  if (len && pinEntry.length < len) return;
  // Without a known length, wait a moment so 5- and 6-digit PINs can be finished.
  clearTimeout(pinTimer);
  pinTimer = setTimeout(async () => {
    const attempt = pinEntry;
    const left = lockoutLeft();
    if (left) { $('#lockMsg').textContent = `Too many tries. Wait ${left} seconds.`; pinEntry = ''; renderDots(); return; }
    if (await checkPin(attempt)) { pinEntry = ''; unlock(); return; }
    if (len || attempt.length >= 6) {
      pinEntry = ''; $('#dots').classList.add('shake'); setTimeout(() => $('#dots').classList.remove('shake'), 400);
      const l2 = lockoutLeft();
      $('#lockMsg').textContent = l2 ? `Too many tries. Wait ${l2} seconds.` : 'Wrong PIN. Try again.';
      renderDots();
    }
  }, len || pinEntry.length >= 6 ? 0 : 700);
}
async function tryBio() {
  const a = account();
  if (!a?.bio) { $('#lockMsg').textContent = 'Fingerprint/face unlock is off. Turn it on in Settings after you sign in.'; return; }
  const r = await biometricUnlock('Unlock Jarvis', 'Use your fingerprint or face');
  if (r.ok) unlock();
  else if (r.code !== 13 && r.code !== 10 && r.code !== 5) $('#lockMsg').textContent = r.message || 'Not recognised. Use your PIN.';
}
function lock() {
  if (!account()) return;
  unlocked = false; pinEntry = '';
  if (voice.active) voice.stop();
  stopSpeaking();
  $('#lockHello').textContent = 'Welcome back, ' + account().name;
  $('#lockMsg').textContent = account().bio ? 'Use your fingerprint, face or PIN' : 'Enter your PIN';
  renderDots();
  show('lock');
  if (account().bio) setTimeout(tryBio, 300);
}
function unlock() {
  unlocked = true;
  show(VIEWS.includes(previous) && !['lock', 'voice', 'landing', 'signup'].includes(previous) ? previous : 'home');
  loadLocal();
  if (pendingShare) { const p = pendingShare; pendingShare = null; window.jarvisSharedFile(p); }
}
$('#forgot').onclick = async () => {
  const r = await dialog({
    title: 'Reset Jarvis?',
    body: 'Without your PIN, the only way in is to reset. This erases your chats, memories, Claude key and account on this phone. A downloaded phone brain is kept.',
    actions: [{ label: 'Erase and start again', kind: 'danger', value: 'reset' }, { label: 'Cancel', kind: 'ghost', value: null }],
  });
  if (r.value === 'reset') { eraseEverything(); location.reload(); }
};

// Auto-lock when Jarvis has been in the background long enough.
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { hiddenAt = Date.now(); if (voice.active) voice.stop(); return; }
  const a = account();
  if (a && unlocked && hiddenAt && Date.now() - hiddenAt >= (a.autoLock ?? 60) * 1000) lock();
  renderStatus();
});

// ---------- Status ----------
let pollTimer = null;
function dlState() { try { return Native ? JSON.parse(Native.downloadStatus(currentLocalModel().file)) : { state: 'none' }; } catch { return { state: 'none' }; } }
function dlPct(st = dlState()) { return st.total > 0 ? Math.floor((st.done / st.total) * 100) : 0; }
const isRunning = (st) => st.state === 'running' || st.state === 'pending' || st.state === 'paused';

function phoneState() {
  if (local.loading) return { v: 'Waking up…', a: '' };
  if (local.ready) return { v: 'Ready', a: currentLocalModel().name.split(' (')[0] + ' model' };
  const st = dlState();
  if (isRunning(st)) return { v: 'Downloading', a: dlPct(st) + '% done' };
  if (hasLocalFile()) return { v: 'Downloaded', a: 'Starts on first question' };
  return { v: 'Not set up', a: 'Download now' };
}
function cloudState() {
  if (!settings.apiKey) return { v: 'Not set up', a: 'Add your key' };
  if (!online()) return { v: 'Offline', a: 'Phone brain will answer' };
  return { v: 'Connected', a: CLAUDE_MODELS[settings.claudeModel].split(' (')[0] };
}
function renderStatus(override) {
  const p = phoneState(), c = cloudState();
  const line = (override || 'Phone: ' + p.v.toLowerCase()) + ' · Claude: ' + c.v.toLowerCase();
  for (const id of ['#status', '#status2']) $(id).textContent = line;
  const on = local.ready || hasLocalFile() || cloudAvailable();
  for (const id of ['#dot', '#dot2']) $(id).className = 'dot ' + (on ? 'on' : 'off');
  if (settings.cloneMode && clone.profile) $('#status2').textContent = 'Clone mode on · ' + line;
  $('#slV').textContent = p.v; $('#slA').textContent = p.a; $('#scV').textContent = c.v; $('#scA').textContent = c.a;
}
local.onStatus = (override, error) => { renderStatus(override); if (error) toast(error); };
window.addEventListener('online', () => renderStatus());
window.addEventListener('offline', () => renderStatus());
window.jarvisNetworkChanged = () => renderStatus();

// ---------- Dashboard ----------
const CHIPS = ['What can you do?', 'Plan my day', 'Remember that ', 'What do you remember?', 'Tell me a fun fact', 'Help me write a message'];
function renderHome() {
  const a = account(), h = new Date().getHours();
  const part = h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
  $('#greet').textContent = part + (a ? ', ' + a.name : '');
  $('#today').textContent = new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
  $('#chips').innerHTML = CHIPS.map((c) => `<button class="chip">${esc(c.trim())}${c.endsWith(' ') ? '…' : ''}</button>`).join('');
  $('#chips').querySelectorAll('.chip').forEach((b, i) => (b.onclick = () => {
    const c = CHIPS[i];
    show('chat');
    if (c.endsWith(' ')) { $('#q').value = c; $('#q').focus(); } else send(c);
  }));
  const rev = [...chat.history].reverse();
  const lastQ = rev.find((x) => x.role === 'user');
  const lastA = rev.find((x) => x.role === 'assistant');
  $('#recent').innerHTML = lastQ
    ? `<div class="q">${esc(lastQ.content)}</div><div class="ans">${esc(lastA ? lastA.content.replace(/[*#`_]/g, '') : '')}</div>`
    : '<div class="ans">No conversations yet. Tap "Tap to talk" or Chat to start.</div>';
  renderStatus();
}
$('#talkBtn').onclick = () => openVoice();
$('#tClone').onclick = () => show('clone');
$('#tChat').onclick = () => show('chat');
$('#recent').onclick = () => show('chat');
$('#tSet').onclick = () => show('settings');
$('#homeSettings').onclick = () => show('settings');
$('#tMem').onclick = () => { show('settings'); setTimeout(() => $('#memCard').scrollIntoView({ behavior: 'smooth' }), 50); };
$('#homeLock').onclick = () => lock();
$('#statLocal').onclick = () => show('settings');
$('#statCloud').onclick = () => { show('settings'); setTimeout(() => $('#apiKey').scrollIntoView({ block: 'center' }), 50); };

// ---------- Chat ----------
const log = $('#log');
const VIA_LABEL = { local: 'On phone', cloud: 'Claude', memory: 'Memory', system: 'Jarvis' };

// Tiny, safe Markdown for answers (escape first, then format).
function md(src) {
  const blocks = [];
  let s = esc(src).replace(/```[a-z]*\n?([\s\S]*?)```/g, (_, code) => { blocks.push(code); return `\u0000${blocks.length - 1}\u0000`; });
  s = s.replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
    .replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<i>$2</i>');
  const out = [];
  let list = null;
  for (const line of s.split('\n')) {
    const ul = line.match(/^\s*[-*•]\s+(.*)/), ol = line.match(/^\s*\d+[.)]\s+(.*)/), h = line.match(/^#{1,6}\s+(.*)/);
    if (ul || ol) {
      const tag = ul ? 'ul' : 'ol';
      if (!list || list !== tag) { if (list) out.push(`</${list}>`); out.push(`<${tag}>`); list = tag; }
      out.push(`<li>${(ul || ol)[1]}</li>`); continue;
    }
    if (list) { out.push(`</${list}>`); list = null; }
    if (h) out.push(`<h4>${h[1]}</h4>`);
    else if (line.trim()) out.push(`<p>${line}</p>`);
  }
  if (list) out.push(`</${list}>`);
  return out.join('').replace(/\u0000(\d+)\u0000/g, (_, i) => `<pre><code>${blocks[i]}</code></pre>`);
}

function setText(node, role, text) { if (role === 'assistant') node.innerHTML = md(text); else node.textContent = text; }
function addBubble(role, text, via) {
  const el = document.createElement('div');
  el.className = 'msg ' + role;
  if (role === 'assistant') {
    const tag = document.createElement('div');
    tag.className = 'tag ' + (via || 'system');
    tag.textContent = VIA_LABEL[via] || 'Jarvis';
    el.appendChild(tag);
  }
  const t = document.createElement('div');
  t.className = 'text';
  setText(t, role, text);
  el.appendChild(t);
  log.appendChild(el);
  $('#empty').hidden = true;
  scrollDown();
  return el;
}
function tagBubble(el, via, note) {
  const tag = el.querySelector('.tag'); if (!tag) return;
  tag.className = 'tag ' + via;
  tag.textContent = (VIA_LABEL[via] || 'Jarvis') + (note ? ' · ' + note : '');
}
function scrollDown() { log.scrollTop = log.scrollHeight; }
function renderChat() {
  log.querySelectorAll('.msg').forEach((n) => n.remove());
  for (const h of chat.history.slice(-40)) addBubble(h.role, h.content, h.via);
  $('#empty').hidden = chat.history.length > 0;
  renderStatus();
}

let busy = false;
function setBusy(b) { busy = b; $('#send').disabled = b; }

async function send(q, opts = {}) {
  q = q.trim();
  if (!q || busy) return null;
  setBusy(true);
  addBubble('user', q);
  let bubble = null, switched = false;
  const result = await answer(q, {
    onStart: (via) => { bubble = addBubble('assistant', '…', via === 'none' ? 'system' : via); },
    onText: (t) => { setText(bubble.querySelector('.text'), 'assistant', t); if (current === 'chat') scrollDown(); },
    onSwitch: (via, note) => { switched = true; tagBubble(bubble, via, note); setText(bubble.querySelector('.text'), 'assistant', '…'); },
  }, opts);
  setText(bubble.querySelector('.text'), 'assistant', result.text || '(no answer)');
  if (!switched) tagBubble(bubble, result.via, result.why);
  if (result.via === 'memory') renderMemories();
  if (!opts.voice && settings.speak && result.via !== 'system') speak(result.text);
  setBusy(false); scrollDown(); renderStatus();
  return result;
}

const autosize = () => { const q = $('#q'); q.style.height = 'auto'; q.style.height = Math.min(q.scrollHeight, 140) + 'px'; };
$('#form').addEventListener('submit', (e) => { e.preventDefault(); const q = $('#q').value; $('#q').value = ''; autosize(); send(q); });
$('#q').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#form').requestSubmit(); } });
$('#q').addEventListener('input', autosize);
$('#chatBack').onclick = () => show('home');
$('#chatMic').onclick = () => openVoice();
document.querySelectorAll('.mode button').forEach((b) => {
  b.classList.toggle('active', b.dataset.mode === settings.mode);
  b.onclick = () => {
    settings.mode = b.dataset.mode; saveSettings();
    document.querySelectorAll('.mode button').forEach((x) => x.classList.toggle('active', x === b));
  };
});

// ---------- Voice ----------
const STATE_TEXT = { listening: 'Listening…', hearing: 'Listening…', thinking: 'Thinking…', speaking: 'Speaking (tap to interrupt)', idle: 'Tap the mic to talk', error: '' };
let voiceState = 'idle';
const voice = createVoice({
  onState: (state, detail) => {
    voiceState = state;
    const orb = $('#vOrb');
    orb.classList.toggle('think', state === 'thinking');
    orb.classList.toggle('breathe', state === 'speaking' || state === 'idle' || state === 'error');
    if (state !== 'hearing' && state !== 'listening') orb.style.transform = '';
    $('#vState').textContent = (state === 'error' || state === 'idle') && detail ? detail : STATE_TEXT[state];
    if (state === 'listening') $('#vHeard').textContent = '';
    if (state === 'speaking') $('#vReply').innerHTML = md(detail || '');
    if (state === 'thinking') $('#vReply').textContent = '';
    const live = state !== 'idle' && state !== 'error';
    $('#vMic').classList.toggle('stop', live);
    $('#vMic').setAttribute('aria-label', live ? 'Stop' : 'Start talking');
  },
  onLevel: (v) => { $('#vOrb').style.transform = `scale(${1 + v * 0.18})`; },
  onPartial: (t) => { $('#vHeard').textContent = t; },
  ask: async (text) => {
    const r = await send(text, { voice: true });
    return r ? r.text : '';
  },
});
function openVoice() {
  show('voice');
  $('#vHeard').textContent = ''; $('#vReply').textContent = '';
  voice.start();
}
function closeVoice() { voice.stop(); show(['chat', 'home', 'settings'].includes(previous) ? previous : 'home'); }
$('#vClose').onclick = closeVoice;
$('#vMic').onclick = () => {
  if (!voice.active) return voice.start();
  if (voiceState === 'speaking') { stopSpeaking(); window.jarvisVoiceEvent?.({ type: 'spoken' }); return; }
  voice.stop();
};

// ---------- Settings ----------
{
  const sel = $('#claudeModel');
  for (const [id, label] of Object.entries(CLAUDE_MODELS)) sel.add(new Option(label, id));
  const ls = $('#localModel');
  for (const [id, m] of Object.entries(LOCAL_MODELS)) ls.add(new Option(`${m.name}, ${m.size}`, id));
}
function openSettings() {
  const a = account() || {};
  $('#apiKey').value = settings.apiKey;
  $('#claudeModel').value = settings.claudeModel;
  $('#localModel').value = settings.localModel;
  $('#wifiOnly').checked = settings.wifiOnly;
  $('#speak').checked = settings.speak;
  $('#userName').value = a.name || '';
  $('#autoLock').value = String(a.autoLock ?? 60);
  const st = biometricStatus();
  $('#bioToggle').checked = !!a.bio && st === 'ok';
  $('#bioToggle').disabled = st !== 'ok';
  $('#bioNote').textContent = st === 'ok' ? 'Uses the fingerprint or face set up on your phone. Your PIN always works too.'
    : st === 'none_enrolled' ? 'Add a fingerprint or face in your phone\'s Settings > Security first.' : 'This phone doesn\'t offer fingerprint or face unlock to apps.';
  $('#ver').textContent = 'Jarvis v2 · your data stays on this phone';
  renderDownload(); renderMemories();
}
$('#setBack').onclick = () => show('home');
$('#apiKey').onchange = (e) => { settings.apiKey = e.target.value.trim(); saveSettings(); renderStatus(); };
$('#claudeModel').onchange = (e) => { settings.claudeModel = e.target.value; saveSettings(); };
$('#localModel').onchange = async (e) => {
  settings.localModel = e.target.value; saveSettings();
  await unloadLocal(); renderDownload();
  if (hasLocalFile()) loadLocal();
};
$('#wifiOnly').onchange = (e) => { settings.wifiOnly = e.target.checked; saveSettings(); renderDownload(); };
$('#speak').onchange = (e) => { settings.speak = e.target.checked; saveSettings(); };
$('#userName').onchange = (e) => {
  const name = e.target.value.trim(); if (!name) return;
  setAccount({ ...account(), name }); settings.name = name; saveSettings();
};
$('#autoLock').onchange = (e) => setAccount({ ...account(), autoLock: Number(e.target.value) });
$('#bioToggle').onchange = async (e) => {
  if (e.target.checked) {
    const r = await biometricUnlock('Turn on quick unlock', 'Confirm it\'s you');
    if (!r.ok) { e.target.checked = false; toast('Not confirmed, so fingerprint/face unlock stays off.'); return; }
  }
  setAccount({ ...account(), bio: e.target.checked });
  toast(e.target.checked ? 'Fingerprint/face unlock is on.' : 'Fingerprint/face unlock is off. Your PIN still works.');
};
$('#changePin').onclick = async () => {
  const cur = await dialog({
    title: 'Change PIN', body: 'First, enter your current PIN.', field: 'Current PIN',
    actions: [{ label: 'Next', value: 'ok', check: async (v) => ((await checkPin(v)) ? null : lockoutLeft() ? `Too many tries. Wait ${lockoutLeft()} seconds.` : 'That PIN is wrong.') }, { label: 'Cancel', kind: 'ghost', value: null }],
  });
  if (cur.value !== 'ok') return;
  const next = await dialog({
    title: 'New PIN', body: 'Choose 4 to 6 numbers.', field: 'New PIN',
    actions: [{ label: 'Save PIN', value: 'ok', check: (v) => (/^\d{4,6}$/.test(v) ? null : 'Use 4 to 6 numbers.') }, { label: 'Cancel', kind: 'ghost', value: null }],
  });
  if (next.value !== 'ok') return;
  await changePin(next.input);
  setAccount({ ...account(), pinLen: next.input.length });
  toast('PIN changed.');
};
$('#testKey').onclick = async () => {
  settings.apiKey = $('#apiKey').value.trim(); saveSettings();
  $('#keyInfo').textContent = 'Testing…';
  try { await claudeClient().models.retrieve(settings.claudeModel); $('#keyInfo').textContent = 'Key works. Claude is connected.'; }
  catch (e) { $('#keyInfo').textContent = friendlyClaudeError(e); }
  renderStatus();
};
$('#clearChat').onclick = async () => {
  const r = await dialog({ title: 'Clear chat history?', body: 'Your memories are kept.', actions: [{ label: 'Clear chats', kind: 'danger', value: 'y' }, { label: 'Cancel', kind: 'ghost', value: null }] });
  if (r.value) { chat.history = []; chat.save(); toast('Chat cleared. Memories kept.'); }
};
$('#resetAll').onclick = async () => {
  const r = await dialog({
    title: 'Reset Jarvis?', body: 'This erases your account, chats, memories and Claude key on this phone. A downloaded phone brain is kept.',
    actions: [{ label: 'Erase everything', kind: 'danger', value: 'y' }, { label: 'Cancel', kind: 'ghost', value: null }],
  });
  if (r.value) { eraseEverything(); location.reload(); }
};

function renderMemories() {
  const ul = $('#memList');
  ul.innerHTML = '';
  if (!mem.list.length) { const li = document.createElement('li'); li.className = 'muted'; li.textContent = 'Nothing yet. Say "remember that…" to add one.'; ul.appendChild(li); return; }
  mem.list.forEach((m, i) => {
    const li = document.createElement('li');
    const span = document.createElement('span'); span.textContent = m.text;
    const b = document.createElement('button'); b.className = 'link red'; b.textContent = 'Forget';
    b.onclick = () => { mem.list.splice(i, 1); mem.save(); renderMemories(); };
    li.append(span, b); ul.appendChild(li);
  });
}

// ---------- Model download (Android DownloadManager, resumes on bad connections) ----------
const mb = (b) => (b > 0 ? Math.round(b / 1048576) + ' MB' : '?');
function renderDownload() {
  const m = currentLocalModel();
  const btn = $('#dlBtn'), del = $('#delBtn'), info = $('#dlInfo'), bar = $('#dlBar');
  if (!Native) { info.textContent = 'Downloads work in the installed Android app.'; btn.hidden = true; del.hidden = true; return; }
  const st = dlState();
  const have = hasLocalFile();
  const running = isRunning(st);
  del.hidden = !have;
  if (have) {
    info.textContent = `${m.name} is on your phone. Works offline.`; btn.hidden = true; bar.style.width = '100%';
  } else if (running) {
    const pct = dlPct(st);
    bar.style.width = pct + '%';
    info.textContent = st.state === 'paused' ? `Paused at ${pct}% (waiting for ${settings.wifiOnly ? 'Wi-Fi' : 'a connection'}). It resumes by itself.` : `Downloading: ${pct}% (${mb(st.done)} of ${mb(st.total)})`;
    btn.hidden = false; btn.textContent = 'Cancel download'; btn.className = 'btn ghost inline';
    btn.onclick = () => { Native.cancelDownload(m.file); renderDownload(); };
  } else {
    info.textContent = st.state === 'failed' ? `Download failed (${st.reason}). Tap to try again.` : `${m.name}, ${m.size}. ${settings.wifiOnly ? 'Downloads on Wi-Fi only.' : 'Uses mobile data if no Wi-Fi.'}`;
    bar.style.width = '0%';
    btn.hidden = false; btn.textContent = 'Download'; btn.className = 'btn inline';
    btn.onclick = () => { Native.startDownload(m.url, m.file, settings.wifiOnly); renderDownload(); };
  }
  if (running && !pollTimer) pollTimer = setInterval(() => { renderDownload(); renderStatus(); }, 1000);
  if (!running && pollTimer) {
    clearInterval(pollTimer); pollTimer = null;
    if (have) { toast('Phone brain downloaded.'); loadLocal(); }
  }
}
$('#delBtn').onclick = async () => {
  const r = await dialog({ title: 'Delete the phone brain?', body: 'Jarvis will need Claude (and internet) until you download it again.', actions: [{ label: 'Delete', kind: 'danger', value: 'y' }, { label: 'Cancel', kind: 'ghost', value: null }] });
  if (!r.value) return;
  await unloadLocal(); Native.deleteModel(currentLocalModel().file); renderDownload(); renderStatus();
};

// ---------- My clone ----------
let parsed = null, chosenMe = null, pendingShare = null;
const lines = (id) => $(id).value.split('\n').map((x) => x.trim()).filter(Boolean);

function renderClone() {
  const d = clone.data;
  const p = clone.profile;
  $('#sources').textContent = d?.sources?.length
    ? `Learned from ${d.sources.length} chat${d.sources.length > 1 ? 's' : ''} (${d.sources.reduce((a, x) => a + x.mine, 0)} of your messages). Share another chat to teach it more.`
    : '';
  for (const id of ['#profileCard', '#tryCard', '#modeCard']) $(id).hidden = !p;
  if (p) {
    $('#pSummary').value = p.summary;
    $('#pStyle').value = p.style.join('\n');
    $('#pPhrases').value = p.phrases.join('\n');
    $('#pAbout').value = p.about.join('\n');
    renderExamples();
    $('#cloneMode').checked = !!settings.cloneMode;
  }
}
function renderExamples() {
  const box = $('#pExamples');
  box.innerHTML = '';
  clone.profile.examples.forEach((e, i) => {
    const d = document.createElement('div'); d.className = 'ex';
    d.innerHTML = `<div class="t">${esc(e.them || '')}</div><div>${esc(e.me)}</div>`;
    const b = document.createElement('button'); b.className = 'link red'; b.textContent = 'Remove'; b.style.minHeight = '36px';
    b.onclick = () => { clone.profile.examples.splice(i, 1); clone.save(); renderExamples(); };
    d.appendChild(b); box.appendChild(d);
  });
}

function showSenders(text, name) {
  parsed = parseChat(text);
  if (parsed.senders.length === 0) { toast('That file doesn\'t look like a WhatsApp chat export.'); return; }
  parsed.name = name;
  const myName = account()?.name?.toLowerCase();
  chosenMe = clone.data?.me && parsed.senders.some((x) => x.name === clone.data.me) ? clone.data.me
    : parsed.senders.find((x) => myName && x.name.toLowerCase().startsWith(myName))?.name || null;
  $('#whoInfo').textContent = `Found ${parsed.msgs.length} messages from ${parsed.senders.length} people in "${name}".`;
  const list = $('#whoList'); list.innerHTML = '';
  for (const sn of parsed.senders.slice(0, 8)) {
    const b = document.createElement('button');
    b.innerHTML = `<span>${esc(sn.name)}</span><span class="small">${sn.count} messages</span>`;
    b.classList.toggle('sel', sn.name === chosenMe);
    b.onclick = () => { chosenMe = sn.name; list.querySelectorAll('button').forEach((x) => x.classList.toggle('sel', x === b)); $('#learnBtn').disabled = false; };
    list.appendChild(b);
  }
  $('#learnBtn').disabled = !chosenMe;
  $('#learnErr').textContent = '';
  $('#whoCard').hidden = false;
  $('#whoCard').scrollIntoView({ behavior: 'smooth' });
}

window.jarvisSharedFile = async (info) => {
  if (!info) return;
  if (account() && !unlocked) { pendingShare = info; return; }
  if (!account()) { toast('Set up Jarvis first, then share the chat again.'); return; }
  if (info.error) { toast('Could not read that file: ' + info.error); return; }
  show('clone');
  try { showSenders(await readExport(info.url, info.name), info.name); }
  catch (e) { toast(e.message || 'Could not read that file.'); }
};
$('#pickFile').onclick = () => $('#fileIn').click();
$('#fileIn').onchange = async (e) => {
  const f = e.target.files[0]; if (!f) return;
  try { showSenders(readBytes(new Uint8Array(await f.arrayBuffer()), f.name), f.name); }
  catch (err) { toast(err.message || 'Could not read that file.'); }
  e.target.value = '';
};

$('#learnBtn').onclick = async () => {
  if (!chosenMe || !parsed) return;
  const err = (m) => { $('#learnErr').textContent = m; };
  if (!settings.apiKey) return err('Learning uses Claude. Add your Claude key in Settings first.');
  if (!online()) return err('You\'re offline. Learning needs internet for a minute.');
  const { samples, mine } = samplesFor(parsed.msgs, chosenMe);
  if (mine < 15) return err(`Only ${mine} of your messages are in this chat. Pick a chat where you've written more (50+ is best).`);
  const btn = $('#learnBtn'); btn.disabled = true; btn.textContent = 'Claude is studying your style…'; err('');
  try {
    const profile = await learnStyle(claudeClient(), { me: chosenMe, samples, existing: clone.profile });
    const sources = [...(clone.data?.sources || []), { name: parsed.name, mine, at: Date.now() }];
    clone.data = { profile, sources, me: chosenMe };
    clone.save();
    $('#whoCard').hidden = true; parsed = null;
    renderClone();
    toast('Your clone learned your style. Check the profile below.');
    $('#profileCard').scrollIntoView({ behavior: 'smooth' });
  } catch (e) {
    console.error(e);
    err(e.status ? friendlyClaudeError(e) : 'Learning failed: ' + (e.message || e));
  } finally { btn.disabled = false; btn.textContent = 'Teach my clone'; }
};
$('#saveProfile').onclick = () => {
  const p = clone.profile;
  Object.assign(p, { summary: $('#pSummary').value.trim(), style: lines('#pStyle'), phrases: lines('#pPhrases'), about: lines('#pAbout') });
  clone.save(); toast('Profile saved.');
};
$('#tryBtn').onclick = async () => {
  const msg = $('#tryIn').value.trim(); if (!msg) return;
  const btn = $('#tryBtn'); btn.disabled = true; btn.textContent = 'Writing…';
  $('#tryOut').hidden = false; $('#tryOut').textContent = '…'; $('#tryCopy').hidden = true;
  const r = await replyAsMe(msg, (t) => { $('#tryOut').textContent = t; });
  $('#tryOut').textContent = r.text;
  $('#tryCopy').hidden = r.via === 'system';
  btn.disabled = false; btn.textContent = 'Write my reply';
};
$('#tryCopy').onclick = async () => {
  try { await navigator.clipboard.writeText($('#tryOut').textContent); toast('Copied. Paste it into WhatsApp.'); }
  catch { toast('Couldn\'t copy. Press and hold the text to copy it.'); }
};
$('#cloneMode').onchange = (e) => {
  settings.cloneMode = e.target.checked; saveSettings();
  toast(e.target.checked ? 'Clone mode on. Jarvis now talks as you.' : 'Clone mode off. Jarvis is Jarvis again.');
};
$('#delClone').onclick = async () => {
  const r = await dialog({ title: 'Delete your clone profile?', body: 'Jarvis forgets your style. Your chats and memories are kept.', actions: [{ label: 'Delete profile', kind: 'danger', value: 'y' }, { label: 'Cancel', kind: 'ghost', value: null }] });
  if (!r.value) return;
  clone.data = null; clone.save(); settings.cloneMode = false; saveSettings(); renderClone();
};
$('#cloneBack').onclick = () => show('home');

// ---------- Start ----------
buildKeypad();
if (!account()) {
  if (settings.name) $('#suName').value = settings.name; // carried over from v1
  show('landing');
} else {
  lock();
}
renderDownload();
