# Jarvis

A phone-only personal AI assistant for Android.

- **On-phone brain:** a small open model (Qwen 2.5 0.5B or Gemma 3 1B) runs inside the app through
  [wllama](https://github.com/ngxson/wllama) (llama.cpp compiled to WebAssembly). Works offline, nothing leaves the phone.
- **Cloud brain:** harder questions go to Claude using your own API key (stored only on the phone).
- **Router:** Auto mode sends short, simple questions to the phone and long, "explain / write / plan",
  or time-sensitive ones to Claude. If the phone brain says it isn't sure, Jarvis asks Claude.
  Offline or no key means phone only. You can force either brain with the buttons above the text box.
- **Sign-in:** local account with a PIN (salted PBKDF2 hash) and optional fingerprint/face unlock through Android BiometricPrompt. Auto-locks in the background.
- **Voice:** hands-free talk mode using the phone's speech recognition and text-to-speech.
- **My clone:** share a WhatsApp chat export into Jarvis; Claude writes a style profile (structured output) that both brains use in clone mode and for "Reply as me" drafts.
- **Memory:** say "remember that …", "what do you remember", or "forget …". Both brains see your memories.

## How it is built

Every push to `main` builds a signed APK in GitHub Actions and publishes it under **Releases**.
Nothing needs to be installed on a computer.

- `web/` – the chat UI and brain logic (bundled by `build.mjs` into the app's assets)
- `app/` – a small Android wrapper: WebView, resumable model downloads (Android DownloadManager), text-to-speech
- `signing/` – the app's signing key, kept fixed so new builds install over old ones
