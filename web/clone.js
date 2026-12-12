// "My clone": learn the user's writing style from exported chats, so Jarvis can talk like them.
import { unzipSync, strFromU8 } from 'fflate';
import { load, save, settings } from './store.js';

// ---------- Stored profile ----------
// { profile: {summary, about[], style[], phrases[], examples[{them, me}]}, sources: [{name, mine, at}], me }
export const clone = {
  data: load('clone', null),
  save() { save('clone', this.data || undefined); },
  get profile() { return this.data?.profile || null; },
};

// ---------- Reading an export ----------
export async function readExport(url, name = '') {
  const buf = new Uint8Array(await (await fetch(url)).arrayBuffer());
  return readBytes(buf, name);
}
export function readBytes(buf, name = '') {
  const isZip = buf[0] === 0x50 && buf[1] === 0x4b; // "PK"
  if (isZip || /\.zip$/i.test(name)) {
    const files = unzipSync(buf, { filter: (f) => /\.txt$/i.test(f.name) });
    const first = Object.keys(files).sort((a, b) => files[b].length - files[a].length)[0];
    if (!first) throw new Error('That zip file has no chat text inside.');
    return strFromU8(files[first]);
  }
  return new TextDecoder('utf-8').decode(buf);
}

// WhatsApp formats:
//   Android: 12/03/2024, 10:15 - Name: message
//   iPhone:  [12/03/2024, 10:15:22] Name: message
const TIME = String.raw`(\d{1,2}[/.\-]\d{1,2}[/.\-]\d{2,4}),?\s+(\d{1,2}[:.]\d{2}(?:[:.]\d{2})?(?:\s?[apAP]\.?\s?[mM]\.?)?)`;
const ANDROID = new RegExp(String.raw`^‎?${TIME}\s+[-–]\s+([^:]{1,60}?):\s([\s\S]*)$`);
const IOS = new RegExp(String.raw`^‎?\[${TIME}\]\s+([^:]{1,60}?):\s([\s\S]*)$`);
const SKIP = /^(<media omitted>|<attached:.*>|‎?(image|video|audio|sticker|gif|document) omitted|this message was deleted|you deleted this message|missed (voice|video) call|null|.*end-to-end encrypted.*|waiting for this message.*)$/i;

export function parseChat(text) {
  const msgs = [];
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    const line = raw.replace(/[‎‏]/g, '');
    const m = line.match(IOS) || line.match(ANDROID);
    if (m) msgs.push({ who: m[3].trim(), text: m[4] });
    else if (msgs.length && line.trim()) msgs[msgs.length - 1].text += '\n' + line;
  }
  const clean = msgs
    .map((x) => ({ who: x.who, text: x.text.replace(/<This message was edited>/gi, '').trim() }))
    .filter((x) => x.text && !SKIP.test(x.text));
  const counts = {};
  for (const x of clean) counts[x.who] = (counts[x.who] || 0) + 1;
  const senders = Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count }));
  return { msgs: clean, senders };
}

/** Turns the chat into "they said / I replied" samples, newest first, within a size budget. */
export function samplesFor(msgs, me, budget = 60000) {
  const turns = [];
  for (let i = 0; i < msgs.length; i++) {
    if (msgs[i].who !== me) continue;
    let mine = msgs[i].text;
    while (i + 1 < msgs.length && msgs[i + 1].who === me) mine += '\n' + msgs[++i].text;
    let j = i, prev = '';
    while (j >= 0 && msgs[j].who === me) j--;
    if (j >= 0) prev = msgs[j].text.slice(0, 200);
    turns.push({ them: prev, me: mine.slice(0, 600) });
  }
  const out = [];
  let size = 0;
  for (let k = turns.length - 1; k >= 0 && size < budget; k--) {
    out.push(turns[k]);
    size += turns[k].them.length + turns[k].me.length + 20;
  }
  return { samples: out.reverse(), mine: msgs.filter((x) => x.who === me).length };
}

// ---------- Learning with Claude ----------
const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'about', 'style', 'phrases', 'examples'],
  properties: {
    summary: { type: 'string', description: 'Two or three sentences on how this person comes across in chats.' },
    about: { type: 'array', items: { type: 'string' }, description: 'Facts the person shares about themselves (work, places, interests, routines).' },
    style: { type: 'array', items: { type: 'string' }, description: 'Concrete writing habits: tone, message length, languages and when they switch, emoji, punctuation, capitals, greetings, sign-offs, humour.' },
    phrases: { type: 'array', items: { type: 'string' }, description: 'Words and expressions they often use, verbatim.' },
    examples: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['them', 'me'], properties: { them: { type: 'string' }, me: { type: 'string' } } },
      description: 'Eight to twelve short, representative exchanges (message received, their reply), lightly anonymised.',
    },
  },
};

export async function learnStyle(client, { me, samples, existing }) {
  const lines = samples.map((s) => (s.them ? `THEM: ${s.them}\n` : '') + `ME: ${s.me}`).join('\n---\n');
  const system = [
    'You study one person\'s chat messages and write a style profile, so an assistant can write and talk exactly like them.',
    'Be concrete and specific to this person. Keep their own words and phrases verbatim, in whatever language they use (for example English, Tok Pisin or a mix).',
    'Privacy: leave out phone numbers, addresses, passwords, money details, health details and anything private about other people. Refer to other people by role (a friend, my sister) rather than name.',
    existing ? 'An earlier profile is included. Merge what you learn into it: keep what still fits, refine it, and add new examples.' : '',
  ].filter(Boolean).join('\n');
  const user = [
    `The person is "${me}". Lines marked ME are theirs; THEM lines are only context.`,
    existing ? `Earlier profile (JSON):\n${JSON.stringify(existing)}` : '',
    `Messages:\n${lines}`,
  ].filter(Boolean).join('\n\n');
  const res = await client.messages.create({
    model: settings.claudeModel,
    max_tokens: 16000,
    system,
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
    messages: [{ role: 'user', content: user }],
  });
  if (res.stop_reason === 'refusal') throw new Error('Claude declined to analyse this chat.');
  const text = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  return JSON.parse(text);
}

// ---------- Using the profile ----------
export function clonePrompt(name, p, { compact = false } = {}) {
  if (!p) return '';
  const who = name || 'the user';
  const ex = (compact ? p.examples.slice(0, 4) : p.examples.slice(0, 12)).map((e) => (e.them ? `Them: ${e.them}\n` : '') + `${who}: ${e.me}`).join('\n\n');
  return [
    `Write and speak as ${who}'s digital clone: in first person, as ${who} would, matching the style below exactly (length, tone, language mix, emoji, punctuation).`,
    `If asked something only the real ${who} would know and it isn't below or in the memories, say you'll need to check rather than inventing it.`,
    `How ${who} comes across: ${p.summary}`,
    `Style:\n- ${(compact ? p.style.slice(0, 6) : p.style).join('\n- ')}`,
    p.phrases.length ? `Typical phrases: ${(compact ? p.phrases.slice(0, 10) : p.phrases).join(' | ')}` : '',
    !compact && p.about.length ? `About ${who}:\n- ${p.about.join('\n- ')}` : '',
    ex ? `Example replies:\n${ex}` : '',
  ].filter(Boolean).join('\n\n');
}
