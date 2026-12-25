// 介面層。所有不可信的文字都用 textContent 放進畫面，整個檔案沒有 innerHTML。

import { maskText } from '../src/core/scan.js';
import { runJob } from '../src/core/jobs.js';
import { CAPABILITY_LABEL } from '../src/core/tool-rules.js';
import { SEVERITIES, SEVERITY_LABEL } from '../src/core/catalog.js';

const EXAMPLES = __EXAMPLES__;
const SURVEY = __SURVEY__;
const $ = (id) => document.getElementById(id);
const FIELDS = ['config', 'tools', 'lock'];

const masked = (id, text) => maskText(text, { prose: id !== 'config' });
// 幾百萬字的文字框每寫一次都要重新排版，所以內容沒變就不寫
function remask(id) {
  const before = $(id).value;
  const after = masked(id, before);
  if (after !== before) $(id).value = after;
}

let report = null;
const view = { severity: '', server: null, mode: 'risky' };

function h(tag, props = {}, ...children) {
  const svg = ['svg', 'path', 'rect', 'g'].includes(tag);
  const node = svg ? document.createElementNS('http://www.w3.org/2000/svg', tag) : document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value);
  }
  node.append(...children.filter((c) => c !== null && c !== undefined && c !== ''));
  return node;
}

// ---- 在背景檢查 ----
// Worker 的程式就是頁面裡核心那一段。有些平台不准 blob: 的 Worker，
// 沙盒 iframe 裡的 Worker 也可能沒有內建的雜湊功能，算不出鎖定檔。
// 所以要等它真的回一聲「準備好了」才用，否則退回主執行緒。
const worker = new Promise((done) => {
  try {
    const source = `${$('core').textContent}\nself.onmessage = async ({ data }) => self.postMessage({ id: data.id, result: await runJob(data.name, data.input) });\nself.postMessage({ ready: Boolean(self.crypto?.subtle) });`;
    const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    const w = new Worker(url);
    const finish = (value) => { clearTimeout(timer); URL.revokeObjectURL(url); done(value); };
    const timer = setTimeout(() => { w.terminate(); finish(null); }, 3000);
    w.onmessage = ({ data }) => { if ('ready' in data) { if (!data.ready) w.terminate(); finish(data.ready ? w : null); } };
    w.onerror = (event) => { event.preventDefault(); finish(null); };
  } catch { done(null); }
});
worker.then((w) => { document.documentElement.dataset.engine = w ? 'worker' : 'main'; });

let jobId = 0;
async function work(name, input) {
  const w = await worker;
  if (!w) {
    // 主執行緒會短暫停住，先讓「檢查中」畫出來
    await new Promise((r) => setTimeout(r, 30));
    return runJob(name, input);
  }
  const id = ++jobId;
  return new Promise((done) => {
    const listen = ({ data }) => { if (data.id === id) { w.removeEventListener('message', listen); done(data.result); } };
    w.addEventListener('message', listen);
    w.postMessage({ id, name, input });
  });
}

// ---- 行李的內容物，畫在 48 x 40 的格子裡 ----
const SHAPES = {
  read: 'M4 10h14l4 5h22v21H4z',
  web: 'M24 4a16 16 0 1 0 .1 0M8 20h32M24 4c-9 9-9 23 0 32M24 4c9 9 9 23 0 32',
  send: 'M4 20 44 5 32 36 22 24zM22 24 44 5',
  write: 'M8 34l3-10L33 4l7 7-21 20z',
  destroy: 'M10 11h28l-3 26H13zM6 11h36M19 11V5h10v6',
  exec: 'M4 6h40v28H4zM11 14l6 6-6 6M21 27h11',
  key: 'M14 11a9 9 0 1 0 .1 0M22 20h22v8M36 20v6',
  talk: 'M4 6h40v22H22l-9 9v-9H4zM14 17h20',
  wide: 'M4 5h40v30H4zM12 13h24v14H12z',
  link: 'M19 26a8 8 0 0 1 0-12l5-5a8 8 0 0 1 12 12M29 14a8 8 0 0 1 0 12l-5 5a8 8 0 0 1-12-12',
};
// 哪些發現值得畫成行李裡的紅色物品
const HOT = {
  C04: ['key', '寫死的密鑰'], C06: ['wide', '範圍過大的資料夾'], C05: ['link', '沒加密的連線'], C02: ['exec', 'shell 指令'], C03: ['exec', '下載後執行'],
  T01: ['talk', '給模型的命令'], T02: ['talk', '隱藏字元'], T05: ['key', '讀取敏感檔案'], T06: ['send', '資料外傳'], T07: ['talk', '指揮別的工具'],
};

function bag(server) {
  const mine = report.findings.filter((f) => f.where.server === server.name);
  const hot = new Map(mine.filter((f) => HOT[f.id] && f.severity !== 'low').map((f) => [HOT[f.id][1], HOT[f.id][0]]));
  const items = [...[...hot].map(([label, shape]) => ({ label, shape, hot: true })), ...server.capabilities.map((c) => ({ label: CAPABILITY_LABEL[c], shape: c }))];
  const drawing = h('svg', { viewBox: '8 0 204 140', preserveAspectRatio: 'xMinYMid meet', 'aria-hidden': 'true' },
    h('path', { class: 'shell', d: 'M86 24V12a6 6 0 0 1 6-6h36a6 6 0 0 1 6 6v12', style: 'fill:none' }),
    h('rect', { class: 'shell', x: 10, y: 24, width: 200, height: 110, rx: 16 }),
    ...items.slice(0, 6).map((item, i) => h('path', { class: item.hot ? 'item hot' : 'item', d: SHAPES[item.shape], transform: `translate(${26 + (i % 3) * 60} ${32 + Math.floor(i / 3) * 49}) rotate(${[-7, 5, 9, 6, -9, -4][i]} 24 20)` })));
  const pick = () => { view.server = view.server === server.name ? null : server.name; render(); };
  return h('button', { type: 'button', class: 'bag', 'aria-pressed': String(view.server === server.name), onclick: pick }, drawing,
    h('strong', {}, server.name || '沒寫名稱的伺服器'),
    hot.size ? h('span', { class: 'hot' }, [...hot.keys()].join('、')) : null,
    h('span', {}, server.capabilities.length ? `可以${server.capabilities.map((c) => CAPABILITY_LABEL[c]).join('、')}` : server.tools.length ? '看不出有什麼能力' : '沒有工具清單，只看了設定'));
}

function findingRow(f, open) {
  const who = [f.where.server, f.where.tool].filter(Boolean).join(' 的 ');
  const row = h('details', { class: 'finding' },
    h('summary', {}, h('span', { class: `level ${f.severity}` }, SEVERITY_LABEL[f.severity]), h('h3', {}, f.title), who ? h('span', { class: 'who' }, who) : null),
    h('div', { class: 'body' },
      f.evidence && !f.diff?.length ? h('p', { class: 'evidence' }, f.evidence) : null,
      f.note ? h('p', {}, f.note) : null,
      h('p', {}, f.why),
      h('p', {}, h('strong', {}, '怎麼處理：'), f.fix),
      ...(f.diff ?? []).map(diffBlock),
      h('p', { class: 'place' }, f.where.path ? `規則 ${f.id}，第 ${f.where.line} 行，${f.where.path}` : `規則 ${f.id}`)));
  row.open = open;
  return row;
}

function diffBlock(d) {
  const box = h('div', { class: 'diff' }, h('p', {}, d.path));
  const words = d.words.length ? d.words : [d.before === null ? null : { type: 'removed', text: d.before }, d.after === null ? null : { type: 'added', text: d.after }].filter(Boolean);
  box.append(h('div', { class: 'evidence' }, ...words.map((w) => (w.type === 'same' ? w.text : h(w.type === 'added' ? 'ins' : 'del', {}, w.text)))));
  return box;
}

const STAMPS = { high: '先別裝', medium: '先看過', low: '先看過', info: '先看過', none: '沒發現' };

function headline() {
  if (!report) return;
  const total = report.findings.length;
  const { high } = report.counts;
  const level = SEVERITIES.find((s) => report.counts[s]) ?? 'none';
  $('verdict').className = level;
  $('stamp').textContent = STAMPS[level];
  $('headline').textContent = total ? (high ? `有 ${high} 項高風險` : `有 ${total} 項要看一下`) : '沒有發現已知問題';
  const example = { risky: '這是範例，三個伺服器各有各的問題。', clean: '這是範例，版本鎖住了，資料夾範圍很小，密鑰也沒有寫死。', own: '' }[view.mode];
  $('subline').textContent = `${example}${total ? (view.server === null ? '點行李可以只看那一個。' : `只顯示「${view.server || '沒寫名稱的伺服器'}」，再點一次恢復。`) : '這不代表沒有風險，還是要看作者和原始碼。'}`;
}

function empty(title, text, problem = false) {
  report = null;
  $('verdict').className = problem ? 'problem' : 'none';
  $('stamp').textContent = '';
  $('headline').textContent = title;
  $('subline').textContent = text;
  render();
}

function render() {
  const bags = $('bags');
  for (const id of ['results', 'keep', 'legend']) $(id).hidden = !report;
  if (!report) {
    $('fix').hidden = true;
    bags.replaceChildren();
    return;
  }
  headline();
  const scroll = bags.scrollLeft;
  bags.replaceChildren(...report.servers.map(bag));
  bags.scrollLeft = scroll;

  const inServer = report.findings.filter((f) => view.server === null || f.where.server === view.server);
  // 同樣嚴重時，「和上次不同」排前面，因為那是使用者特地要比對的
  const rank = (f) => SEVERITIES.indexOf(f.severity) * 2 + (f.where.source === 'lock' ? 0 : 1);
  const shown = inServer.filter((f) => !view.severity || f.severity === view.severity).sort((a, b) => rank(a) - rank(b));
  const choices = [['', '全部', inServer.length], ...SEVERITIES.map((s) => [s, SEVERITY_LABEL[s], inServer.filter((f) => f.severity === s).length])];
  $('filters').replaceChildren(...(report.findings.length ? choices.filter(([key, , n]) => !key || n || key === view.severity).map(([key, label, n]) =>
    h('button', { type: 'button', 'aria-pressed': String(view.severity === key), 'data-key': key, onclick: () => { view.severity = key; render(); $('filters').querySelector(`[data-key="${key}"]`)?.focus(); } }, `${label} ${n}`)) : []));
  $('list').replaceChildren(...(shown.length ? shown.map((f, i) => findingRow(f, i === 0)) : [h('p', { class: 'quiet' }, report.findings.length ? '這個範圍沒有項目。' : '沒有要處理的項目。')]));
}

let running = 0;
async function check({ animate = true } = {}) {
  const mine = ++running;
  // 先遮罩再檢查，原始密鑰不會留在畫面上，也不會進到報告
  for (const id of FIELDS) remask(id);
  view.severity = '';
  view.server = null;
  $('copied').textContent = '';
  const slow = setTimeout(() => { $('headline').textContent = '檢查中'; $('subline').textContent = '內容比較長，請等一下。'; }, 200);
  const { ok, error, stack } = await work('scan', { config: $('config').value, tools: [{ text: $('tools').value }], lock: $('lock').value });
  clearTimeout(slow);
  // 檢查途中又按了一次，只採用最後一次
  if (mine !== running) return;
  if (!ok) {
    if (stack) console.warn(stack);
    empty('這份內容讀不懂', error || '程式遇到沒預料到的情況，請換一份內容試試。', true);
    return;
  }
  report = ok;
  render();
  if (animate) sweep();
  if ($('lock-out').closest('details').open) showLock();
  else $('lock-out').value = '';
  versions.clear();
  await showFix();
}

function sweep() {
  const belt = $('belt');
  belt.classList.remove('scanning');
  void belt.offsetWidth; // 重新觸發動畫
  belt.classList.add('scanning');
}
$('belt').addEventListener('animationend', (event) => { if (event.target === $('belt')) $('belt').classList.remove('scanning'); });

// ---- 修好的設定檔 ----
const versions = new Map();

async function showFix({ keepRows = false } = {}) {
  const text = $('config').value;
  const mine = running;
  const { ok } = text.trim() ? await work('fix', { text, versions: Object.fromEntries(versions), envStyle: $('env-style').value }) : {};
  if (mine !== running) return;
  $('fix').hidden = !ok || !(ok.changes.length || ok.advice.length);
  if ($('fix').hidden) return;
  $('fixed').value = ok.text;
  const pins = ok.changes.filter((c) => c.kind === 'pin').length;
  const secrets = ok.changes.length - pins;
  $('fix-note').textContent = ok.changes.length
    ? `改了 ${[pins && `${pins} 處版本`, secrets && `${secrets} 處密鑰`].filter(Boolean).join('、')}。其他內容、排版和註解都沒動。${ok.blanks ? `還有 ${ok.blanks} 個版本要填，網頁不連網，所以查不到。` : ''}`
    : '沒有可以自動修的地方，下面這些要你自己決定。';
  // 正在打字時不重畫輸入框，游標才不會跳走
  if (keepRows) {
    ok.changes.forEach((c, i) => { const row = $('changes').children[i]; if (row) row.querySelector('ins').textContent = c.after; });
    return;
  }
  $('changes').replaceChildren(...ok.changes.map(changeRow));
  $('advice').replaceChildren(...(ok.advice.length ? [h('h3', {}, '這些沒有改，要你決定'), h('ul', {}, ...ok.advice.map((a) => h('li', {}, h('strong', {}, [a.server, a.title].filter(Boolean).join('：')), h('span', {}, a.fix))))] : []));
}

function changeRow(c, i) {
  const row = h('div', { class: 'change' },
    h('h3', {}, c.title, c.server ? h('span', { class: 'quiet' }, c.server) : null),
    h('p', { class: 'evidence' }, h('del', {}, c.before), h('ins', {}, c.after)));
  if (c.kind === 'pin') {
    const id = `version-${i}`;
    row.append(h('p', { class: 'version' }, h('label', { for: id }, '要用的版本'), h('input', { id, inputmode: 'decimal', placeholder: '例如 1.2.3', autocomplete: 'off', oninput: (event) => { versions.set(c.key, event.target.value); showFix({ keepRows: true }); } })));
  } else row.append(h('p', { class: 'quiet' }, c.note));
  return row;
}

// ---- 真實套件的彙總圖 ----
const ABILITIES = { env: '讀環境變數', files: '讀檔案', network: '連線到網路', write: '寫入或刪除檔案', exec: '執行其他程式', dynamic: '執行時才組出的程式碼', install: '安裝時執行腳本' };

function survey() {
  const { packages, tools, readme, signals, groups, date } = SURVEY;
  $('survey-title').textContent = `我們讀了 ${packages} 個公開套件`;
  $('survey-note').textContent = `${date} 從 npm 取得，只讀不執行，取出 ${tools.toLocaleString('en-US')} 個工具。說明文件有設定範例的 ${readme.packagesWithConfig} 個套件裡，${readme.unpinned} 個教人用沒鎖版本的寫法。這裡只放總數，不點名任何套件。`;

  const abilities = Object.entries(ABILITIES).map(([key, label]) => ({ label, n: signals[key].packages, rate: signals[key].rate })).sort((a, b) => b.n - a.n);
  const bars = h('figure', {}, h('figcaption', {}, h('h3', {}, '程式碼裡出現哪些能力'), h('p', { class: 'quiet' }, '有這些能力不等於有問題，只是裝之前該知道。')),
    h('div', { class: 'bars' }, ...abilities.map((a) => h('div', { class: 'bar' }, h('span', {}, a.label), h('span', { class: 'track' }, h('span', { class: 'fill', style: `width:${a.rate}%` })), h('span', { class: 'value' }, `${Math.round(a.rate)}%`)))));

  const names = { holdout: '第一組', confirm: '第二組' };
  const most = Math.max(...groups.flatMap((g) => [g.before.alerts, g.after.alerts]));
  const lines = groups.flatMap((g) => [['舊規則', g.before], ['新規則', g.after]].map(([version, r]) => ({ label: `${names[g.key]}，${version}`, ...r })));
  const alerts = h('figure', {}, h('figcaption', {}, h('h3', {}, '我們的警示有多少是真的'), h('p', { class: 'quiet' }, '兩組都是改規則時沒看過的套件，每一筆由 Claude 判讀。看完第一組後規則又改過一次，才測第二組。')),
    h('p', { class: 'key' }, h('span', { class: 'dot' }), '說得對', h('span', { class: 'dot off' }), '誤報'),
    h('div', { class: 'bars' }, ...lines.map((l) => h('div', { class: 'bar' }, h('span', {}, l.label), h('span', { class: 'track plain' }, h('span', { class: 'fill', style: `width:${(l.valid / most) * 100}%` }), h('span', { class: 'fill off', style: `width:${(l.wrong / most) * 100}%` })), h('span', { class: 'value' }, `${l.valid} 對，${l.wrong} 誤`)))),
    h('p', { class: 'quiet' }, `新規則在第二組的 ${groups[1].withTools} 個套件裡，${groups[1].after.packagesWithFalseAlerts} 個有誤報（${groups[1].after.falsePackageRate}%），舊規則是 ${groups[1].before.packagesWithFalseAlerts} 個。`));
  $('charts').replaceChildren(bars, alerts);
  $('tables').replaceChildren(
    table(['能力', '套件數', '比例'], abilities.map((a) => [a.label, a.n, `${a.rate}%`])),
    table(['組別與規則', '警示', '說得對', '誤報', '有誤報的套件'], lines.map((l) => [l.label, l.alerts, l.valid, l.wrong, `${l.packagesWithFalseAlerts}（${l.falsePackageRate}%）`])));
}

const table = (head, rows) => h('div', { class: 'scroll' }, h('table', {}, h('thead', {}, h('tr', {}, ...head.map((t) => h('th', { scope: 'col' }, t)))), h('tbody', {}, ...rows.map((r) => h('tr', {}, ...r.map((c, i) => (i ? h('td', {}, String(c)) : h('th', { scope: 'row' }, String(c)))))))));

// ---- 複製與存檔 ----
async function copy(text, source, status, label) {
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch {
    // 沙盒 iframe 可能不給剪貼簿權限，退回舊方法
    const area = h('textarea', { 'aria-hidden': 'true', style: 'position:fixed;opacity:0;height:1px' });
    area.value = text;
    document.body.append(area);
    area.select();
    ok = document.execCommand('copy');
    area.remove();
  }
  if (!ok && source) { source.closest('details')?.setAttribute('open', ''); if (source.value !== text) source.value = text; source.select(); }
  status.textContent = ok ? `${label}已複製` : source ? '瀏覽器不讓網頁複製。內容已選取，請按 Ctrl 或 Command 加 C' : '瀏覽器不讓網頁複製，請自己選取文字';
}

// 發佈平台提供的下載功能，沒有就只留複製
(async () => {
  try {
    const downloads = await window.claude?.use?.('downloads');
    if (!downloads) return;
    $('save-fixed').hidden = false;
    $('save-fixed').addEventListener('click', async () => {
      try { await downloads.save({ filename: 'mcp-config.fixed.json', data: $('fixed').value }); $('fixed-status').textContent = '已存檔'; } catch { $('fixed-status').textContent = '沒有存成，請改用複製'; }
    });
  } catch { /* 沒有這個功能時，複製按鈕仍然可用 */ }
})();

function asText(r) {
  const rows = r.findings.map((f) => `[${SEVERITY_LABEL[f.severity]}] ${f.id} ${f.title}\n${[[f.where.server, f.where.tool].filter(Boolean).join(' / '), f.evidence, f.note, `處理：${f.fix}`].filter(Boolean).join('\n')}`);
  return [...(rows.length ? rows : [r.message]), '由「登機前」靜態檢查產生。沒列出來的不代表沒有風險。'].join('\n\n');
}

// ---- 操作 ----
function setMode(mode) {
  view.mode = mode;
  document.body.dataset.mode = mode;
  for (const button of $('modes').children) button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
}

function fill(values) {
  for (const id of FIELDS) $(id).value = values[id] ?? '';
  $('lock-field').open = Boolean(values.lock);
}

for (const button of $('modes').children) {
  button.addEventListener('click', () => {
    const { mode } = button.dataset;
    setMode(mode);
    fill(EXAMPLES[mode] ?? {});
    if (EXAMPLES[mode]) check();
    else {
      running++;
      empty('等你放行李', '貼上設定檔或工具清單，再按「檢查」。');
      $('config').focus();
    }
  });
}
for (const id of FIELDS) {
  // 貼上後立刻遮罩，不等到按下檢查
  $(id).addEventListener('paste', () => setTimeout(() => remask(id)));
  $(id).addEventListener('change', () => remask(id));
  // 改過範例之後就不再是範例
  $(id).addEventListener('input', () => setMode('own'));
}
for (const input of document.querySelectorAll('input[type=file]')) {
  input.addEventListener('change', async () => {
    const [file] = input.files;
    if (!file) return;
    if (view.mode !== 'own') { setMode('own'); fill({}); }
    $(input.dataset.for).value = masked(input.dataset.for, await file.text());
    input.value = '';
  });
}
$('form').addEventListener('submit', async (event) => {
  event.preventDefault();
  await check();
  if (matchMedia('(max-width: 820px)').matches) $('belt').scrollIntoView({ block: 'start' });
});
// 鎖定檔可能很長，打開才放進文字框
const lockText = () => (report ? JSON.stringify(report.lock, null, 2) : '');
function showLock() { $('lock-out').value = lockText(); }
$('lock-out').closest('details').addEventListener('toggle', (event) => { if (event.target.open) showLock(); });
$('env-style').addEventListener('change', () => showFix());
$('copy-fixed').addEventListener('click', () => copy($('fixed').value, $('fixed'), $('fixed-status'), '設定檔'));
$('copy-lock').addEventListener('click', () => copy(lockText(), $('lock-out'), $('copied'), '鎖定檔'));
$('copy-report').addEventListener('click', () => copy(asText(report), null, $('copied'), '檢查結果'));
$('copy-command').addEventListener('click', async () => {
  const status = { set textContent(text) { $('copy-command').textContent = text.length < 8 ? text : '請自己選取'; } };
  await copy($('command').textContent, null, status, '');
});

setMode('risky');
fill(EXAMPLES.risky);
survey();
check({ animate: false });
