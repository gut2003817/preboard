// 把 web/ 與 src/ 合成單一檔案 dist/index.html。
// 不用打包工具：每個模組包成一個函式，回傳它 export 的東西，再依相依順序接起來。
// 各模組有自己的範圍，所以不同檔案可以有同名的函式。只支援這個專案用到的 import 與 export 寫法，遇到別的會報錯。
//
// 產出兩個 script：核心與介面。Web Worker 直接拿核心那一段的文字來跑，不必再嵌一份。
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(resolve(root, p), 'utf8');
const IMPORT = /^import\s+\{([^}]*)\}\s+from\s+'(\.[^']+)';\n/gm;
const EXPORT_LIST = /^export \{([^}]*)\};?$/gm;
const EXPORT = /^export (?=(?:async )?(?:function|const|class) ([\w$]+))/gm;

const ids = new Map();
let count = 0;
function bundle(file) {
  if (ids.has(file)) {
    if (!ids.get(file)) throw new Error(`模組互相引用：${file}`);
    return '';
  }
  ids.set(file, '');
  const source = readFileSync(file, 'utf8');
  const near = (path) => resolve(dirname(file), path);
  const before = [...source.matchAll(IMPORT)].map((m) => bundle(near(m[2]))).join('');
  const names = [...source.matchAll(EXPORT)].map((m) => m[1]);
  for (const [, list] of source.matchAll(EXPORT_LIST)) for (const item of list.split(',')) { const [local, name = local] = item.trim().split(' as '); names.push(`${name}: ${local}`); }
  const body = source
    .replace(IMPORT, (_, list, path) => `const {${list.replaceAll(' as ', ': ')}} = ${ids.get(near(path))};\n`)
    .replace(EXPORT_LIST, '').replace(EXPORT, '');
  if (/^(?:import|export)\b/m.test(body)) throw new Error(`這種 import 或 export 寫法還不支援：${file}`);
  const id = `module${++count}`;
  ids.set(file, id);
  return `${before}const ${id} = (() => {\n${body}\nreturn { ${names.join(', ')} };\n})();\n`;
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
const demo = Object.fromEntries(['package.json', 'index.js', 'lib/setup.js'].map((p) => [p, read(`examples/demo-package/${p}`)]));
const embed = (value) => JSON.stringify(value).replace(/</g, '\\u003c');

const jobs = resolve(root, 'src/core/jobs.js');
const core = `'use strict';\n${bundle(jobs)}const { runJob } = ${ids.get(jobs)};\n`;
const app = `'use strict';\n${bundle(resolve(root, 'web/app.js')).replace('__EXAMPLES__', () => embed(examples)).replace('__SURVEY__', () => embed(survey)).replace('__DEMO__', () => embed(demo))}`;
for (const script of [core, app]) if (/<\/?script/i.test(script)) throw new Error('程式裡有會提早結束 script 標籤的文字');
new Function(core + app.replace("'use strict';", ''));

const hash = (text) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
const csp = [
  "default-src 'none'",
  // 'self' 是給發佈平台用的：下載功能由平台從同一個網域載入模組，擋掉就拿不到
  `script-src 'self' ${hash(core)} ${hash(app)}`,
  // 只有按下檢查套件或查版本時才會連到這兩個地方
  "connect-src 'self' https://registry.npmjs.org https://pypi.org",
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
