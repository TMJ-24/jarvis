// Jarvis brains: on-device model (wllama / llama.cpp), Claude, the router between them, and memories.
import { Wllama } from '@wllama/wllama';
import Anthropic from '@anthropic-ai/sdk';
import { Native, settings, load, save, account } from './store.js';
import { clone, clonePrompt } from './clone.js';

export const LOCAL_MODELS = {
  fast: {
    name: 'Fast (Qwen 2.5, 0.5B)',
    size: 'about 490 MB',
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
export const CLAUDE_MODELS = {
  'claude-opus-5-5': 'Claude Opus 5.5 (smartest)',
  'claude-sonnet-5-5': 'Claude Sonnet 5.5 (balanced)',
  'claude-haiku-5-5': 'Claude Haiku 5.5 (cheapest)',
};

// ---------- Memories & history ----------
export const mem = {
  list: load('memories', []), // [{text, at}]
  save() { save('memories', this.list); },
};
export const chat = {
  history: load('history', []), // [{role, content, via, at}]
  save() { save('history', this.history.slice(-60)); },
};

function systemPrompt({ forLocal, voice }) {
  const now = new Date();
  const name = account()?.name || settings.name;
  const cloneOn = settings.cloneMode && clone.profile;
  const lines = [
    cloneOn ? `You are ${name || 'the user'}'s digital clone, living in their Jarvis app.` : 'You are Jarvis, a friendly, capable personal assistant living on the user\'s Android phone.',
    'Answer clearly and briefly. Use plain language. Prefer short paragraphs over long lists.',
    `Current local date and time: ${now.toLocaleString()}.`,
  ];
  if (name) lines.push(`The user's name is ${name}.`);
  if (mem.list.length) {
    lines.push('Things the user asked you to remember:');
    for (const m of mem.list.slice(-30)) lines.push('- ' + m.text);
  }
  if (cloneOn) lines.push(clonePrompt(name, clone.profile, { compact: forLocal }));
  if (voice) lines.push('This is a spoken conversation: reply in one to three short sentences, with no lists, headings, markdown or emoji.');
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
export const local = { wllama: null, ready: false, loading: false, file: null, onStatus: () => {} };

export function currentLocalModel() { return LOCAL_MODELS[settings.localModel] || LOCAL_MODELS.fast; }
export function hasLocalFile(file = currentLocalModel().file) { return Native ? Native.hasModel(file) : false; }

export async function loadLocal() {
  const m = currentLocalModel();
  if (local.ready && local.file === m.file) return true;
  if (local.loading) return false;
  if (!hasLocalFile(m.file)) { local.onStatus(); return false; }
  local.loading = true;
  local.onStatus('Waking up the phone brain…');
  try {
    if (local.wllama) { try { await local.wllama.exit(); } catch {} }
    local.wllama = new Wllama({ default: new URL('wllama.wasm', location.href).href }, { suppressNativeLog: true });
    const res = await fetch('/model/' + encodeURIComponent(m.file));
    if (!res.ok) throw new Error('Model file not readable (' + res.status + ')');
    const blob = await res.blob();
    await local.wllama.loadModel([blob], { n_ctx: 2048, n_gpu_layers: 0 });
    local.ready = true; local.file = m.file;
  } catch (e) {
    console.error(e);
    local.ready = false;
    local.onStatus(null, 'The phone brain could not start: ' + (e.message || e));
  } finally {
    local.loading = false;
    local.onStatus();
  }
  return local.ready;
}

export async function unloadLocal() {
  if (local.wllama) { try { await local.wllama.exit(); } catch {} }
  local.wllama = null; local.ready = false; local.file = null;
}

async function askLocal(messages, onText, opts) {
  let text = '';
  await local.wllama.createChatCompletion({
    messages: [{ role: 'system', content: opts.system?.(true) || systemPrompt({ forLocal: true, voice: opts.voice }) }, ...tail(messages, 6)],
    max_tokens: opts.voice ? 160 : 400,
    temperature: 0.6, top_k: 40, top_p: 0.9,
    stream: true,
    onData: (chunk) => {
      const d = chunk?.choices?.[0]?.delta?.content;
      if (d) { text += d; onText(text); }
    },
  });
  return text.trim();
}

// ---------- Cloud brain (Claude) ----------
export function claudeClient() {
  return new Anthropic({ apiKey: settings.apiKey, dangerouslyAllowBrowser: true });
}

async function askClaude(messages, onText, opts) {
  const model = settings.claudeModel;
  const params = {
    model,
    max_tokens: opts.voice ? 2000 : 64000,
    system: opts.system?.(false) || systemPrompt({ forLocal: false, voice: opts.voice }),
    output_config: { effort: opts.voice ? 'low' : model === 'claude-opus-5-5' ? 'medium' : 'low' },
    messages: tail(messages, 20),
  };
  // Server-side refusal fallback (Opus / Sonnet only; Haiku has none).
  if (model !== 'claude-haiku-5-5') {
    params.betas = ['server-side-fallback-2026-07-01'];
    params.fallbacks = 'default';
  }
  let text = '';
  const stream = claudeClient().beta.messages.stream(params);
  for await (const ev of stream) {
    if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') { text += ev.delta.text; onText(text); }
  }
  const final = await stream.finalMessage();
  if (final.stop_reason === 'refusal') text = text || 'Claude declined to answer that one.';
  return text.trim();
}

export function friendlyClaudeError(e) {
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

export function online() { return Native ? Native.isOnline() : navigator.onLine; }
export function cloudAvailable() { return !!settings.apiKey && online(); }

function decide(q, mode) {
  const localOk = local.ready || hasLocalFile();
  if (mode === 'local') return localOk ? { via: 'local' } : { via: cloudAvailable() ? 'cloud' : 'none' };
  if (mode === 'cloud') return cloudAvailable() ? { via: 'cloud' } : { via: localOk ? 'local' : 'none' };
  if (!cloudAvailable()) return localOk ? { via: 'local' } : { via: 'none' };
  if (!localOk) return { via: 'cloud' };
  if (q.trim().split(/\s+/).length > 35) return { via: 'cloud', why: 'long question' };
  if (HARD.test(q)) return { via: 'cloud', why: 'needs deeper thinking' };
  if (FRESH.test(q)) return { via: 'cloud', why: 'may need current info' };
  return { via: 'local', canEscalate: true };
}

// ---------- Memory commands ----------
function memoryCommand(q) {
  const m = q.match(/^\s*(?:(?:hey |ok )?jarvis[, ]+)?remember(?: that)?\s+(.+)/i);
  if (m) {
    mem.list.push({ text: m[1].trim().replace(/[.!]+$/, ''), at: Date.now() });
    mem.save();
    return 'Got it. I\'ll remember that.';
  }
  if (/^\s*(what do you remember|what have you remembered|list (your )?memories)/i.test(q)) {
    return mem.list.length ? 'Here\'s what I remember:\n' + mem.list.map((x) => '• ' + x.text).join('\n') : 'I haven\'t been asked to remember anything yet.';
  }
  const f = q.match(/^\s*forget\s+(?:that\s+)?(.+)/i);
  if (f) {
    const key = f[1].toLowerCase().trim().replace(/[.!]+$/, '');
    const before = mem.list.length;
    mem.list = mem.list.filter((x) => !x.text.toLowerCase().includes(key));
    mem.save();
    return before === mem.list.length ? 'I didn\'t find anything like that to forget.' : 'Done, forgotten.';
  }
  return null;
}

export function setupHint() {
  if (!online() && !hasLocalFile()) return 'I\'m offline and my phone brain isn\'t downloaded yet. Connect to Wi-Fi and download it in Settings.';
  return 'To answer, I need either the phone brain (Settings, Download) or a Claude key (Settings, Claude key).';
}

/**
 * Answers one question.
 * ui.onStart(via) -> called when the brain is chosen; ui.onText(text) streams; ui.onSwitch(via, note).
 * Returns { text, via, why } where via is local | cloud | memory | system.
 */
export async function answer(q, ui, opts = {}) {
  chat.history.push({ role: 'user', content: q, at: Date.now() });
  const done = (text, via, why) => {
    if (via === 'system') chat.history.pop(); // keep user/assistant alternating
    else { chat.history.push({ role: 'assistant', content: text, via, at: Date.now() }); }
    chat.save();
    return { text, via, why };
  };

  const memReply = memoryCommand(q);
  if (memReply) { ui.onStart('memory'); return done(memReply, 'memory'); }

  const plan = decide(q, opts.mode || settings.mode);
  const msgs = chat.history.map(({ role, content }) => ({ role, content }));
  ui.onStart(plan.via);
  try {
    if (plan.via === 'none') return done(setupHint(), 'system');
    if (plan.via === 'local') {
      if (!(await loadLocal())) throw new Error('local-unavailable');
      let ans = await askLocal(msgs, ui.onText, opts);
      if (plan.canEscalate && cloudAvailable() && (UNSURE.test(ans) || ans.length < 2)) {
        ui.onSwitch('cloud', 'phone brain was unsure, asked Claude');
        ans = await askClaude(msgs, ui.onText, opts);
        return done(ans, 'cloud', 'phone brain was unsure');
      }
      return done(ans, 'local', plan.why);
    }
    const ans = await askClaude(msgs, ui.onText, opts);
    return done(ans, 'cloud', plan.why);
  } catch (e) {
    console.error(e);
    if (plan.via === 'cloud' && local.ready) {
      ui.onSwitch('local', 'Claude unreachable, answered on phone');
      try { return done(await askLocal(msgs, ui.onText, opts), 'local'); } catch {}
    }
    const msg = plan.via === 'cloud' ? friendlyClaudeError(e)
      : e.message === 'local-unavailable' ? setupHint() : 'Something went wrong: ' + e.message;
    return done(msg, 'system');
  }
}

/** Drafts a reply to someone else's message, written as the user. Not added to chat history. */
export async function replyAsMe(message, onText) {
  const name = account()?.name || settings.name || 'me';
  const sys = (compact) => [
    `You draft replies for ${name}. Reply exactly as ${name} would, using their style. Output only the reply text, nothing else.`,
    clonePrompt(name, clone.profile, { compact }),
    mem.list.length ? 'Things to remember:\n- ' + mem.list.slice(-20).map((m) => m.text).join('\n- ') : '',
  ].filter(Boolean).join('\n\n');
  const msgs = [{ role: 'user', content: `Someone sent me this message:\n"""\n${message}\n"""\nWrite my reply.` }];
  if (cloudAvailable()) {
    try { return { text: await askClaude(msgs, onText, { system: sys }), via: 'cloud' }; }
    catch (e) { if (!(await loadLocal())) return { text: friendlyClaudeError(e), via: 'system' }; }
  }
  if (await loadLocal()) return { text: await askLocal(msgs, onText, { system: sys }), via: 'local' };
  return { text: setupHint(), via: 'system' };
}
