// Jarvis v1: on-device brain (wllama / llama.cpp) + Claude handoff.
import { Wllama } from '@wllama/wllama';
import Anthropic from '@anthropic-ai/sdk';

const $ = (s) => document.querySelector(s);
const Native = window.Android || null; // bridge from MainActivity (absent in a plain browser)

// ---------- Settings & storage ----------
const LOCAL_MODELS = {
  fast: {
    name: 'Fast (Qwen 2.5, 0.5B)',
    size: 'about 400 MB',
    file: 'qwen2.5-0.5b-instruct-q4_k_m.gguf',
    url: 'https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/resolve/main/qwen2.5-0.5b-instruct-q4_k_m.gguf',
  },
  smart: {
    name: 'Smarter (Gemma 3, 1B)',
    size: 'about 800 MB',
    file: 'gemma-3-1b-it-Q4_K_M.gguf',
    url: 'https://huggingface.co/ggml-org/gemma-3-1b-it-GGUF/resolve/main/gemma-3-1b-it-Q4_K_M.gguf',
  },
};
const CLAUDE_MODELS = {
  'claude-opus-5-5': 'Claude Opus 5.5 (smartest)',
  'claude-sonnet-5-5': 'Claude Sonnet 5.5 (balanced)',
  'claude-haiku-5-5': 'Claude Haiku 5.5 (cheapest)',
};
const DEFAULTS = {
  apiKey: '', claudeModel: 'claude-opus-5-5', localModel: 'fast',
  mode: 'auto', wifiOnly: true, speak: false, name: '',
};

function load(key, fallback) {
  try { const v = localStorage.getItem('jarvis.' + key); return v == null ? fallback : JSON.parse(v); }
  catch { return fallback; }
}
function save(key, value) {
  try { localStorage.setItem('jarvis.' + key, JSON.stringify(value)); } catch {}
}
const settings = Object.assign({}, DEFAULTS, load('settings', {}));
let memories = load('memories', []);      // [{text, at}]
let history = load('history', []);        // [{role, content, via}]
const saveSettings = () => save('settings', settings);
const saveHistory = () => save('history', history.slice(-60));
const saveMemories = () => save('memories', memories);

// ---------- System prompt (shared by both brains) ----------
function systemPrompt(forLocal) {
  const now = new Date();
  const lines = [
    'You are Jarvis, a friendly, capable personal assistant living on the user\'s Android phone.',
    'Answer clearly and briefly. Use plain language. Prefer short paragraphs over long lists.',
    `Current local date and time: ${now.toLocaleString()}.`,
  ];
  if (settings.name) lines.push(`The user's name is ${settings.name}.`);
  if (memories.length) {
    lines.push('Things the user asked you to remember:');
    for (const m of memories.slice(-30)) lines.push('- ' + m.text);
  }
  if (forLocal) lines.push('If you do not know something or it needs current information, say "I\'m not sure" rather than guessing.');
  return lines.join('\n');
}

// Last n turns, always starting with a user turn.
function tail(msgs, n) {
  const t = msgs.slice(-n);
  while (t.length && t[0].role !== 'user') t.shift();
  return t;
}

// ---------- Local brain ----------
const local = { wllama: null, ready: false, loading: false, file: null };

function modelUrl(file) { return '/model/' + encodeURIComponent(file); }

function hasLocalFile(file) {
  if (Native) return Native.hasModel(file);
  return false;
}

async function loadLocal() {
  const m = LOCAL_MODELS[settings.localModel];
  if (local.ready && local.file === m.file) return true;
  if (local.loading) return false;
  if (!hasLocalFile(m.file)) { renderBrainStatus(); return false; }
  local.loading = true;
  renderBrainStatus('Waking up the on-phone brain…');
  try {
    if (local.wllama) { try { await local.wllama.exit(); } catch {} }
    local.wllama = new Wllama({ default: new URL('wllama.wasm', location.href).href }, { suppressNativeLog: true });
    const res = await fetch(modelUrl(m.file));
    if (!res.ok) throw new Error('Model file not readable (' + res.status + ')');
    const blob = await res.blob();
    await local.wllama.loadModel([blob], { n_ctx: 2048, n_gpu_layers: 0 });
    local.ready = true; local.file = m.file;
  } catch (e) {
    console.error(e);
    local.ready = false;
    toast('The on-phone brain could not start: ' + (e.message || e));
  } finally {
    local.loading = false;
    renderBrainStatus();
  }
  return local.ready;
}

async function askLocal(messages, onText) {
  let text = '';
  await local.wllama.createChatCompletion({
    messages: [{ role: 'system', content: systemPrompt(true) }, ...tail(messages, 6)],
    max_tokens: 400,
    temperature: 0.6,
    top_k: 40,
    top_p: 0.9,
    stream: true,
    onData: (chunk) => {
      const d = chunk?.choices?.[0]?.delta?.content;
      if (d) { text += d; onText(text); }
    },
  });
  return text.trim();
}

// ---------- Cloud brain (Claude) ----------
async function askClaude(messages, onText) {
  const client = new Anthropic({ apiKey: settings.apiKey, dangerouslyAllowBrowser: true });
  const model = settings.claudeModel;
  const params = {
    model,
    max_tokens: 64000,
    system: systemPrompt(false),
    output_config: { effort: model === 'claude-opus-5-5' ? 'medium' : 'low' },
    messages: tail(messages, 20),
  };
  // Server-side refusal fallback (Opus / Sonnet only; Haiku has none).
  if (model !== 'claude-haiku-5-5') {
    params.betas = ['server-side-fallback-2026-07-01'];
    params.fallbacks = 'default';
  }
  let text = '';
  const stream = client.beta.messages.stream(params);
  for await (const ev of stream) {
    if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') {
      text += ev.delta.text; onText(text);
    }
  }
  const final = await stream.finalMessage();
  if (final.stop_reason === 'refusal') text = text || 'Claude declined to answer that one.';
  return text.trim();
}

function friendlyClaudeError(e) {
  const s = e?.status;
  if (s === 401) return 'Your Claude API key was rejected. Check it in Settings.';
  if (s === 400 && /credit|balance/i.test(e?.message || '')) return 'Your Claude account is out of credit. Top up at console.anthropic.com.';
  if (s === 429) return 'Claude is busy or your account hit its limit. Try again in a minute.';
  if (s === 529 || s >= 500) return 'Claude is having trouble right now. Try again shortly.';
  return 'Could not reach Claude (' + (e?.message || 'network problem') + ').';
}

// ---------- Router ----------
const HARD = /\b(explain|why|how does|how do|analy[sz]e|compare|plan|strategy|write|draft|essay|email|letter|code|program|debug|translate|summari[sz]e|research|pros and cons|step[- ]by[- ]step|recipe|itinerary|business|legal|medical|calculate)\b/i;
const FRESH = /\b(today|tonight|tomorrow|yesterday|latest|news|current|recent|now|weather|price|score|this week|this year|20\d\d)\b/i;
const UNSURE = /(i'?m not sure|i do not know|i don'?t know|i cannot|i can'?t (help|answer)|as an ai|i don'?t have (access|information)|not able to)/i;

function online() { return Native ? Native.isOnline() : navigator.onLine; }
function cloudAvailable() { return !!settings.apiKey && online(); }

function decide(q, mode) {
  const localOk = local.ready || hasLocalFile(LOCAL_MODELS[settings.localModel].file);
  if (mode === 'local') return localOk ? { via: 'local' } : { via: cloudAvailable() ? 'cloud' : 'none', why: 'The on-phone brain is not downloaded yet.' };
  if (mode === 'cloud') return cloudAvailable() ? { via: 'cloud' } : { via: localOk ? 'local' : 'none', why: settings.apiKey ? 'You are offline.' : 'No Claude key set.' };
  // auto
  if (!cloudAvailable()) return localOk ? { via: 'local' } : { via: 'none' };
  if (!localOk) return { via: 'cloud' };
  const words = q.trim().split(/\s+/).length;
  if (words > 35) return { via: 'cloud', why: 'long question' };
  if (HARD.test(q)) return { via: 'cloud', why: 'needs deeper thinking' };
  if (FRESH.test(q)) return { via: 'cloud', why: 'may need current info' };
  return { via: 'local', canEscalate: true };
}

// ---------- Memory commands ----------
function handleMemoryCommand(q) {
  const m = q.match(/^\s*(?:jarvis[, ]+)?remember(?: that)?\s+(.+)/i);
  if (m) {
    memories.push({ text: m[1].trim().replace(/[.!]+$/, ''), at: Date.now() });
    saveMemories(); renderMemories();
    return 'Got it. I\'ll remember that.';
  }
  if (/^\s*(what do you remember|what have you remembered|list (your )?memories)/i.test(q)) {
    return memories.length ? 'Here\'s what I remember:\n' + memories.map((x) => '• ' + x.text).join('\n') : 'I haven\'t been asked to remember anything yet.';
  }
  const f = q.match(/^\s*forget\s+(.+)/i);
  if (f) {
    const key = f[1].toLowerCase().trim();
    const before = memories.length;
    memories = memories.filter((x) => !x.text.toLowerCase().includes(key));
    saveMemories(); renderMemories();
    return before === memories.length ? 'I didn\'t find anything like that to forget.' : 'Done, forgotten.';
  }
  return null;
}

// ---------- Chat ----------
let busy = false;

async function send(q, forced) {
  q = q.trim();
  if (!q || busy) return;
  busy = true; setBusy(true);
  addBubble('user', q);
  history.push({ role: 'user', content: q });

  const memReply = handleMemoryCommand(q);
  if (memReply) { finish(memReply, 'memory'); return; }

  const plan = decide(q, forced || settings.mode);
  const msgs = history.filter((h) => h.role === 'user' || h.role === 'assistant').map(({ role, content }) => ({ role, content }));
  const bubble = addBubble('assistant', '', plan.via);
  const set = (t) => { bubble.querySelector('.text').textContent = t; scrollDown(); };

  try {
    if (plan.via === 'none') {
      finish(setupHint(), 'system', bubble); return;
    }
    if (plan.via === 'local') {
      set('…');
      if (!(await loadLocal())) throw new Error('local-unavailable');
      let ans = await askLocal(msgs, set);
      if (plan.canEscalate && cloudAvailable() && (UNSURE.test(ans) || ans.length < 2)) {
        tagBubble(bubble, 'cloud', 'Phone brain was unsure, asked Claude');
        set('…');
        ans = await askClaude(msgs, set);
        finish(ans, 'cloud', bubble); return;
      }
      finish(ans, 'local', bubble, plan.why); return;
    }
    set('…');
    const ans = await askClaude(msgs, set);
    finish(ans, 'cloud', bubble, plan.why);
  } catch (e) {
    console.error(e);
    if (plan.via === 'cloud' && local.ready) {
      tagBubble(bubble, 'local', 'Claude unreachable, answered on phone');
      try { const ans = await askLocal(msgs, set); finish(ans, 'local', bubble); return; } catch {}
    }
    const msg = plan.via === 'cloud' ? friendlyClaudeError(e) : (e.message === 'local-unavailable' ? setupHint() : 'Something went wrong: ' + e.message);
    finish(msg, 'system', bubble);
  }
}

function finish(text, via, bubble, why) {
  if (!bubble) bubble = addBubble('assistant', '', via);
  bubble.querySelector('.text').textContent = text || '(no answer)';
  if (why && !bubble.dataset.tagged) tagBubble(bubble, via, why);
  if (via === 'local' || via === 'cloud' || via === 'memory') {
    history.push({ role: 'assistant', content: text, via });
    saveHistory();
    if (settings.speak && Native && Native.speak) Native.speak(text);
  } else {
    history.pop(); // drop the unanswered user turn so history alternates
  }
  busy = false; setBusy(false); scrollDown();
}

function setupHint() {
  const m = LOCAL_MODELS[settings.localModel];
  if (!online() && !hasLocalFile(m.file)) return 'I\'m offline and my on-phone brain isn\'t downloaded yet. Connect to Wi-Fi and tap Settings > Download.';
  return 'To answer, I need either the on-phone brain (Settings > Download) or a Claude key (Settings > Claude key).';
}

// ---------- UI ----------
const log = $('#log');
const VIA_LABEL = { local: 'On phone', cloud: 'Claude', memory: 'Memory', system: 'Jarvis', none: 'Jarvis' };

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
  t.textContent = text;
  el.appendChild(t);
  log.appendChild(el);
  $('#empty').hidden = true;
  scrollDown();
  return el;
}
function tagBubble(el, via, note) {
  const tag = el.querySelector('.tag');
  if (!tag) return;
  tag.className = 'tag ' + via;
  tag.textContent = VIA_LABEL[via] + (note ? ' · ' + note : '');
  el.dataset.tagged = '1';
}
function scrollDown() { log.scrollTop = log.scrollHeight; }
function setBusy(b) { $('#send').disabled = b; $('#q').disabled = b; document.body.classList.toggle('busy', b); }

let toastTimer;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), 5000);
}

function renderHistory() {
  log.querySelectorAll('.msg').forEach((n) => n.remove());
  for (const h of history.slice(-40)) addBubble(h.role, h.content, h.via);
  $('#empty').hidden = history.length > 0;
}

function renderBrainStatus(override) {
  const m = LOCAL_MODELS[settings.localModel];
  const phone = override || (local.ready ? 'Phone brain ready' : hasLocalFile(m.file) ? 'Phone brain downloaded' : 'Phone brain not downloaded');
  const cloud = !settings.apiKey ? 'no Claude key' : online() ? 'Claude online' : 'offline';
  $('#status').textContent = phone + ' · ' + cloud;
  $('#dot').className = 'dot ' + (local.ready || cloudAvailable() ? 'on' : 'off');
  renderDownload();
}

// ---------- Settings sheet ----------
function openSettings() {
  $('#sheet').hidden = false;
  $('#apiKey').value = settings.apiKey;
  $('#claudeModel').value = settings.claudeModel;
  $('#localModel').value = settings.localModel;
  $('#wifiOnly').checked = settings.wifiOnly;
  $('#speak').checked = settings.speak;
  $('#userName').value = settings.name;
  renderDownload(); renderMemories();
}
function closeSettings() { $('#sheet').hidden = true; renderBrainStatus(); }

function renderMemories() {
  const ul = $('#memList');
  if (!ul) return;
  ul.innerHTML = '';
  if (!memories.length) { const li = document.createElement('li'); li.className = 'muted'; li.textContent = 'Nothing yet. Say "remember that…" in the chat.'; ul.appendChild(li); return; }
  memories.forEach((m, i) => {
    const li = document.createElement('li');
    const span = document.createElement('span'); span.textContent = m.text;
    const b = document.createElement('button'); b.className = 'link'; b.textContent = 'Forget';
    b.onclick = () => { memories.splice(i, 1); saveMemories(); renderMemories(); };
    li.append(span, b); ul.appendChild(li);
  });
}

// ---------- Model download (native DownloadManager, resumes on bad connections) ----------
let pollTimer = null;
function renderDownload() {
  const box = $('#dl');
  if (!box) return;
  const m = LOCAL_MODELS[settings.localModel];
  const btn = $('#dlBtn'), del = $('#delBtn'), info = $('#dlInfo'), bar = $('#dlBar');
  if (!Native) { info.textContent = 'Downloads work in the installed Android app.'; btn.hidden = true; del.hidden = true; return; }
  const st = JSON.parse(Native.downloadStatus(m.file));
  del.hidden = !hasLocalFile(m.file);
  if (hasLocalFile(m.file)) {
    info.textContent = `${m.name} is on your phone. Works offline.`; btn.hidden = true; bar.style.width = '100%';
  } else if (st.state === 'running' || st.state === 'pending' || st.state === 'paused') {
    const pct = st.total > 0 ? Math.floor((st.done / st.total) * 100) : 0;
    bar.style.width = pct + '%';
    info.textContent = st.state === 'paused' ? `Paused at ${pct}% (waiting for ${settings.wifiOnly ? 'Wi-Fi' : 'a connection'}). It will resume by itself.` : `Downloading ${m.name}: ${pct}% (${mb(st.done)} of ${mb(st.total)})`;
    btn.hidden = false; btn.textContent = 'Cancel download';
    btn.onclick = () => { Native.cancelDownload(m.file); renderDownload(); };
    if (!pollTimer) pollTimer = setInterval(() => { renderDownload(); }, 1000);
    return;
  } else {
    info.textContent = st.state === 'failed' ? `Download failed (${st.reason}). Tap to try again.` : `${m.name}, ${m.size}. ${settings.wifiOnly ? 'Downloads on Wi-Fi only.' : 'Uses mobile data if no Wi-Fi.'}`;
    bar.style.width = '0%';
    btn.hidden = false; btn.textContent = 'Download';
    btn.onclick = () => { Native.startDownload(m.url, m.file, settings.wifiOnly); renderDownload(); };
  }
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; if (hasLocalFile(m.file)) { toast('Phone brain downloaded.'); loadLocal(); } }
}
const mb = (b) => (b > 0 ? Math.round(b / 1048576) + ' MB' : '?');

// ---------- Wire up ----------
{
  const sel = $('#claudeModel');
  for (const [id, label] of Object.entries(CLAUDE_MODELS)) sel.add(new Option(label, id));
  const ls = $('#localModel');
  for (const [id, m] of Object.entries(LOCAL_MODELS)) ls.add(new Option(`${m.name}, ${m.size}`, id));

  $('#form').addEventListener('submit', (e) => { e.preventDefault(); const q = $('#q').value; $('#q').value = ''; autosize(); send(q); });
  $('#q').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#form').requestSubmit(); } });
  const autosize = () => { const q = $('#q'); q.style.height = 'auto'; q.style.height = Math.min(q.scrollHeight, 140) + 'px'; };
  $('#q').addEventListener('input', autosize);

  document.querySelectorAll('.mode button').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === settings.mode);
    b.onclick = () => {
      settings.mode = b.dataset.mode; saveSettings();
      document.querySelectorAll('.mode button').forEach((x) => x.classList.toggle('active', x === b));
    };
  });

  $('#openSettings').onclick = openSettings;
  $('#closeSettings').onclick = closeSettings;
  $('#apiKey').onchange = (e) => { settings.apiKey = e.target.value.trim(); saveSettings(); };
  $('#claudeModel').onchange = (e) => { settings.claudeModel = e.target.value; saveSettings(); };
  $('#localModel').onchange = (e) => { settings.localModel = e.target.value; saveSettings(); local.ready = false; renderDownload(); if (hasLocalFile(LOCAL_MODELS[settings.localModel].file)) loadLocal(); };
  $('#wifiOnly').onchange = (e) => { settings.wifiOnly = e.target.checked; saveSettings(); renderDownload(); };
  $('#speak').onchange = (e) => { settings.speak = e.target.checked; saveSettings(); };
  $('#userName').onchange = (e) => { settings.name = e.target.value.trim(); saveSettings(); };
  $('#delBtn').onclick = async () => {
    const m = LOCAL_MODELS[settings.localModel];
    if (local.wllama) { try { await local.wllama.exit(); } catch {} }
    local.ready = false; local.wllama = null;
    Native.deleteModel(m.file); renderDownload(); renderBrainStatus();
  };
  $('#testKey').onclick = async () => {
    settings.apiKey = $('#apiKey').value.trim(); saveSettings();
    $('#keyInfo').textContent = 'Testing…';
    try {
      const client = new Anthropic({ apiKey: settings.apiKey, dangerouslyAllowBrowser: true });
      await client.models.retrieve(settings.claudeModel);
      $('#keyInfo').textContent = 'Key works. Claude is connected.';
    } catch (e) { $('#keyInfo').textContent = friendlyClaudeError(e); }
  };
  $('#clearChat').onclick = () => { history = []; saveHistory(); renderHistory(); toast('Chat cleared. Memories kept.'); };

  window.addEventListener('online', () => renderBrainStatus());
  window.addEventListener('offline', () => renderBrainStatus());
  window.jarvisNetworkChanged = () => renderBrainStatus(); // called by native code

  renderHistory();
  renderBrainStatus();
  if (!settings.apiKey && !hasLocalFile(LOCAL_MODELS[settings.localModel].file)) openSettings();
  else loadLocal();
}
