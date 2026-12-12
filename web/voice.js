// Hands-free voice chat: phone speech recognition -> Jarvis brain -> phone text-to-speech -> listen again.
import { Native } from './store.js';

export function plainForSpeech(text) {
  return String(text)
    .replace(/```[\s\S]*?```/g, ' (code shown on screen) ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^#+\s*/gm, '')
    .replace(/[*_~>#]+/g, '')
    .replace(/^\s*[-•]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 3500);
}

export function speak(text) {
  if (Native && Native.speak) Native.speak(plainForSpeech(text));
}
export function stopSpeaking() { if (Native && Native.stopSpeaking) Native.stopSpeaking(); }

export function voiceSupported() {
  try { return !!(Native && Native.voiceAvailable()); } catch { return false; }
}

const ERRORS = {
  permission: 'Jarvis needs the microphone. Allow it when Android asks, or in Settings > Apps > Jarvis > Permissions.',
  unavailable: 'Speech recognition isn\'t available on this phone. Install or update the "Speech Recognition & Synthesis" or Google app.',
  2: 'Speech recognition needs internet on this phone. Try again when online, or type instead.',
  4: 'The speech service had a problem. Try again.',
  9: 'Jarvis needs the microphone permission.',
  13: 'Speech recognition needs a language pack. Download one in your phone\'s voice settings.',
};

/**
 * Creates a voice session.
 * hooks: onState(state, detail) where state = listening | hearing | thinking | speaking | idle | error;
 *        onLevel(0..1); onPartial(text); ask(text) -> Promise<string answer>
 */
export function createVoice(hooks) {
  let active = false, misses = 0, retries = 0;

  function listen() {
    if (!active) return;
    hooks.onState('listening');
    Native.startListening();
  }

  window.jarvisVoiceEvent = async (ev) => {
    if (!active || !ev) return;
    switch (ev.type) {
      case 'ready': hooks.onState('listening'); break;
      case 'speaking': hooks.onState('hearing'); break;
      case 'level': hooks.onLevel(Math.max(0, Math.min(1, (ev.value + 2) / 12))); break;
      case 'partial': hooks.onPartial(ev.text); break;
      case 'final': {
        const text = (ev.text || '').trim();
        if (!text) return miss();
        misses = 0; retries = 0;
        hooks.onPartial(text);
        hooks.onState('thinking');
        let reply = '';
        try { reply = await hooks.ask(text); } catch (e) { reply = 'Sorry, something went wrong.'; }
        if (!active) return;
        hooks.onState('speaking', reply);
        speak(reply);
        break;
      }
      case 'spoken': if (active) setTimeout(listen, 250); break;
      case 'error': {
        const c = String(ev.code);
        if (c === '6' || c === '7') return miss(); // heard nothing / no match
        if ((c === '5' || c === '8' || c === '11') && retries++ < 2) return setTimeout(listen, 400); // busy, retry
        active = false;
        hooks.onState('error', ERRORS[c] || 'Voice stopped (code ' + c + '). Tap the mic to try again.');
        break;
      }
    }
  };

  function miss() {
    if (++misses >= 2) { active = false; hooks.onState('idle', 'I\'m here when you need me. Tap the mic to talk.'); return; }
    setTimeout(listen, 250);
  }

  return {
    get active() { return active; },
    start() {
      if (!voiceSupported()) { hooks.onState('error', ERRORS.unavailable); return; }
      stopSpeaking();
      active = true; misses = 0; retries = 0;
      listen();
    },
    stop() {
      active = false;
      try { Native.cancelListening(); } catch {}
      stopSpeaking();
      hooks.onState('idle');
    },
    // Tap while listening = "I'm done talking"
    finishTalking() { try { Native.stopListening(); } catch {} },
  };
}
