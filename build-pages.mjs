// Sestaví statické demo do docs/ (GitHub Pages): npm run build:pages
import { build } from 'esbuild';
import { cpSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';

rmSync('docs', { recursive: true, force: true });
mkdirSync('docs', { recursive: true });
await build({
  entryPoints: ['src/browser.ts'], outfile: 'docs/browser.js', bundle: true, format: 'esm',
  platform: 'browser', target: 'es2022', minify: true, // Node-only větve PGlite (NodeFS …) se v prohlížeči nevolají; nahradíme je prázdným modulem
  alias: Object.fromEntries(['fs', 'fs/promises', 'path', 'zlib', 'module', 'url', 'stream', 'stream/promises', 'crypto', 'os', 'child_process'].flatMap((m) => [[m, './scripts/empty.js'], [`node:${m}`, './scripts/empty.js']])),
});
for (const f of ['pglite.wasm', 'pglite.data', 'initdb.wasm']) {
  try { cpSync(`node_modules/@electric-sql/pglite/dist/${f}`, `docs/${f}`); } catch {}
}
const html = readFileSync('public/index.html', 'utf8')
  .replace('</body>', '<script type="module" src="./browser.js"></script>\n</body>')
  .replace('<span class="tag">prototyp · smyšlená data</span>', '<span class="tag">prototyp · smyšlená data · běží celé v prohlížeči, data se po obnovení stránky smažou</span>');
writeFileSync('docs/index.html', html);
writeFileSync('docs/.nojekyll', '');
