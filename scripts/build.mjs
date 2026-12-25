// 把 web/ 與 src/core/ 合成單一檔案 dist/index.html。
// 不用打包工具：模組數量少，依相依順序接起來、拿掉 import/export 就夠了。
// 代價是所有模組共用同一個範圍，最外層名稱不能重複。重複時 new Function 會直接報錯，不會默默蓋掉。
//
// 產出兩個 script：核心與介面。Web Worker 直接拿核心那一段的文字來跑，不必再嵌一份。
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(resolve(root, p), 'utf8');
const IMPORT = /^import\s+(?:[\s\S]*?\s+from\s+)?'([^']+)';\n/gm;

const done = new Set();
function bundle(file) {
  if (done.has(file)) return '';
  done.add(file);
  const source = readFileSync(file, 'utf8');
  const before = [...source.matchAll(IMPORT)].map((m) => bundle(resolve(dirname(file), m[1]))).join('');
  return `${before}${source.replace(IMPORT, '').replace(/^export (?=(?:async |const |function|class ))/gm, '')}\n`;
}

const examples = {
  risky: { config: read('examples/claude_desktop_config.json'), tools: read('examples/tools.json'), lock: read('examples/preboard.lock.json') },
  clean: { config: read('examples/clean-config.json'), tools: read('examples/clean-tools.json'), lock: '' },
};
// 只放彙總，而且只挑畫面用得到的欄位
const s = JSON.parse(read('eval/realworld/results/summary.json'));
const pick = ({ alerts, valid, wrong, packagesWithFalseAlerts, falsePackageRate }) => ({ alerts, valid, wrong, packagesWithFalseAlerts, falsePackageRate });
const survey = {
  date: s.collected.main[0].slice(0, 10), packages: s.packages, tools: s.extractionAll.tools, withTools: s.extractionAll.withTools, rate: s.extractionAll.rate, readme: s.readme, signals: s.signals,
  groups: ['holdout', 'confirm'].map((key) => ({ key, withTools: s.extraction[key].withTools, before: pick(s.evaluation[key].baseline), after: pick(s.evaluation[key].current) })),
};
const embed = (value) => JSON.stringify(value).replace(/</g, '\\u003c');

const core = `'use strict';\n${bundle(resolve(root, 'src/core/jobs.js'))}`;
const app = `'use strict';\n${bundle(resolve(root, 'web/app.js')).replace('__EXAMPLES__', () => embed(examples)).replace('__SURVEY__', () => embed(survey))}`;
for (const script of [core, app]) if (/<\/script|<!--/i.test(script)) throw new Error('程式裡有會提早結束 script 標籤的文字');
new Function(core + app.replace("'use strict';", ''));

const hash = (text) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
const csp = [
  "default-src 'none'",
  // 'self' 是給發佈平台用的：下載功能由平台從同一個網域載入模組，擋掉就拿不到
  `script-src 'self' ${hash(core)} ${hash(app)}`,
  "connect-src 'self'",
  // Worker 從這個檔案自己的內容產生，沒有外部來源
  'worker-src blob:',
  "style-src 'unsafe-inline' https://fonts.googleapis.com",
  'font-src https://fonts.gstatic.com',
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');
const html = read('web/index.html')
  .replace('__CSP__', () => csp)
  .replace('/* __STYLE__ */', () => read('web/style.css'))
  .replace('/* __CORE__ */', () => core)
  .replace('/* __SCRIPT__ */', () => app);
mkdirSync(resolve(root, 'dist'), { recursive: true });
writeFileSync(resolve(root, 'dist/index.html'), html);
console.log(`dist/index.html ${(Buffer.byteLength(html) / 1024).toFixed(0)} KB`);
