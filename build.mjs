// Bundles the web UI into the Android app's assets folder.
import { build } from 'esbuild';
import { mkdirSync, copyFileSync } from 'node:fs';
const out = 'app/src/main/assets/www';
mkdirSync(out, { recursive: true });
await build({
  entryPoints: ['web/app.js'], bundle: true, format: 'esm', minify: true,
  target: ['chrome100'], outfile: `${out}/app.js`, logLevel: 'info',
});
copyFileSync('web/index.html', `${out}/index.html`);
copyFileSync('node_modules/@wllama/wllama/esm/wasm/wllama.wasm', `${out}/wllama.wasm`);
