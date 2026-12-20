// Build: bundles everything into ONE self-contained HTML file (docs/index.html).
// One request, no CDN, works offline once cached, and opens straight from disk.
import * as esbuild from 'esbuild';
import fs from 'fs';

const t0 = Date.now();
const worker = await esbuild.build({ entryPoints: ['src/worker.js'], bundle: true, minify: true, format: 'iife', write: false, target: 'es2020' });
const workerSrc = worker.outputFiles[0].text;

const app = await esbuild.build({
  entryPoints: ['src/main.js'], bundle: true, minify: true, format: 'iife', write: false, target: 'es2020', legalComments: 'none',
  plugins: [{ name: 'virtual-worker', setup(b) {
    b.onResolve({ filter: /^virtual:worker$/ }, () => ({ path: 'worker', namespace: 'virtual' }));
    b.onLoad({ filter: /.*/, namespace: 'virtual' }, () => ({ contents: 'export default ' + JSON.stringify(workerSrc), loader: 'js' }));
  } }],
});
const css = (await esbuild.transform(fs.readFileSync('src/style.css', 'utf8'), { loader: 'css', minify: true })).code;
const lwc = fs.readFileSync('node_modules/lightweight-charts/dist/lightweight-charts.standalone.' + (process.env.NEC_DEBUG ? 'development' : 'production') + '.js', 'utf8');
const safe = (s) => s.replace(/<\/script/gi, '<\\/script');
const html = fs.readFileSync('src/index.html', 'utf8')
  .replace('/*CSS*/', () => css)
  .replace('/*LWC*/', () => safe(lwc))
  .replace('/*APP*/', () => safe(app.outputFiles[0].text));
// A fingerprint of the finished page. The standalone chart compares it with the copy on GitHub
// to tell whether a newer version exists. Same sources, same fingerprint.
const { createHash } = await import('crypto');
const build = createHash('sha256').update(html).digest('hex').slice(0, 12);
const page = html.replace('<head>', () => `<head><meta name="nec-build" content="${build}">`);
fs.mkdirSync('docs', { recursive: true });
fs.writeFileSync('docs/index.html', page);
const kb = (n) => (n / 1024).toFixed(0) + ' KB';
const { gzipSync } = await import('zlib');
console.log(`docs/index.html ${kb(page.length)} (${kb(gzipSync(page).length)} gzipped) · build ${build} · app ${kb(app.outputFiles[0].text.length)} · worker ${kb(workerSrc.length)} · built in ${Date.now() - t0} ms`);
