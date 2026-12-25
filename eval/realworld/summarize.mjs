// 第四步：把 private/ 裡的逐筆結果與判讀，整理成不含任何名稱的彙總。
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const at = (p) => new URL(p, import.meta.url);
const read = (p) => JSON.parse(readFileSync(at(p), 'utf8'));
const [main, extra] = [read('./private/extracted.json'), read('./private/extracted-confirm.json')];
const [sampleMain, sampleExtra] = [read('./private/sample.json'), read('./private/sample-confirm.json')];
const judgments = read('./private/judgments.json');
const misses = read('./private/misses.json');
const rows = [...main.rows, ...extra.rows];
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);
const count = (list, key) => Object.fromEntries(Object.entries(Object.groupBy(list, key)).map(([k, v]) => [k, v.length]).sort());

// Wilson 95% 信賴區間，樣本小的時候比直接加減標準誤可靠
function wilson(k, n) {
  if (!n) return null;
  const z = 1.96, p = k / n, d = 1 + z * z / n;
  const mid = (p + z * z / (2 * n)) / d, half = (z / d) * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n));
  return [mid - half, mid + half].map((x) => Math.round(Math.max(0, x) * 1000) / 10);
}

const extraction = {};
const evaluation = {};
for (const set of ['dev', 'holdout', 'confirm']) {
  const mine = rows.filter((r) => r.set === set);
  const withTools = mine.filter((r) => r.tools?.length);
  const tools = withTools.flatMap((r) => r.tools);
  extraction[set] = {
    packages: mine.length, withTools: withTools.length, rate: pct(withTools.length, mine.length),
    withDescriptions: mine.filter((r) => r.tools?.some((t) => t.tool.description)).length,
    tools: tools.length, described: tools.filter((t) => t.tool.description).length, withSchema: tools.filter((t) => t.tool.inputSchema).length, annotated: tools.filter((t) => t.tool.annotations).length,
    byPattern: count(tools, (t) => t.how), parseFailures: mine.reduce((n, r) => n + (r.blind?.failed.length ?? 0), 0),
  };
  evaluation[set] = {};
  for (const version of ['baseline', 'current']) {
    const run = read(`./private/hits-${version}-${set}.json`);
    const alerts = judgments.filter((j) => j.set === set && j.version === version && j.kind === 'tool');
    const wrong = alerts.filter((j) => j.label === '誤報');
    const falsePackages = new Set(wrong.map((j) => j.pkg)).size;
    const falseTools = new Set(wrong.map((j) => `${j.pkg}\0${j.tool}`)).size;
    const config = judgments.filter((j) => j.set === set && j.version === version && j.kind === 'config');
    evaluation[set][version] = {
      ranAt: run.ranAt, coreSha256: run.coreSha256,
      alerts: alerts.length, valid: alerts.length - wrong.length, wrong: wrong.length, precision: pct(alerts.length - wrong.length, alerts.length),
      packagesWithAlerts: new Set(alerts.map((j) => j.pkg)).size, packagesWithFalseAlerts: falsePackages, falsePackageRate: pct(falsePackages, withTools.length), falsePackageRate95: wilson(falsePackages, withTools.length),
      toolsWithFalseAlerts: falseTools, falseToolRate: Math.round((falseTools / tools.length) * 10000) / 100,
      missesFound: misses[version][set]?.length ?? null,
      byRule: Object.fromEntries(Object.entries(Object.groupBy(alerts, (j) => j.rule)).sort().map(([k, v]) => [k, { valid: v.filter((j) => j.label === '成立').length, wrong: v.filter((j) => j.label === '誤報').length }])),
      readmeConfig: { alerts: config.length, unpinned: config.filter((j) => j.rule === 'C01').length, falseSecrets: config.filter((j) => j.rule === 'C04').length },
    };
  }
}

const SIGNALS = ['network', 'files', 'write', 'env', 'exec', 'envAll', 'dynamic', 'install'];
const readable = rows.filter((r) => r.configs?.length);
const unpinned = new Set(judgments.filter((j) => j.version === 'current' && j.rule === 'C01').map((j) => j.pkg));
const annotatedTools = rows.flatMap((r) => r.tools ?? []);
const summary = {
  note: '只有彙總，沒有套件名稱。判讀者是 Claude，不是資安專家的共識。',
  source: 'npm registry 公開搜尋', query: sampleMain.plan.query,
  collected: { main: [sampleMain.startedAt, sampleMain.frozenAt], confirm: [sampleExtra.startedAt, sampleExtra.frozenAt] },
  strata: { main: sampleMain.plan.strata, confirm: sampleExtra.plan.strata }, searchTotal: sampleMain.totals,
  excluded: { main: sampleMain.excluded, confirm: sampleExtra.excluded },
  packages: rows.length, owners: new Set([...sampleMain.sample, ...sampleExtra.sample].map((s) => s.owner)).size,
  extractorSha256: main.extractorSha256, extraction,
  extractionAll: { withTools: rows.filter((r) => r.tools?.length).length, rate: pct(rows.filter((r) => r.tools?.length).length, rows.length), tools: annotatedTools.length, annotated: annotatedTools.filter((t) => t.tool.annotations).length },
  evaluation, missMethod: misses.method,
  signals: Object.fromEntries(SIGNALS.map((k) => { const n = rows.filter((r) => r.signals?.[k]).length; return [k, { packages: n, rate: pct(n, rows.length) }]; })),
  readme: { packagesWithConfig: readable.length, unpinned: readable.filter((r) => unpinned.has(r.name)).length, rate: pct(readable.filter((r) => unpinned.has(r.name)).length, readable.length) },
  privateFiles: Object.fromEntries(['sample.json', 'sample-confirm.json', 'extracted.json', 'extracted-confirm.json', 'judgments.json', 'misses.json'].map((f) => [f, createHash('sha256').update(readFileSync(at(`./private/${f}`))).digest('hex')])),
};
mkdirSync(at('./results/'), { recursive: true });
const text = JSON.stringify(summary, null, 2);
// 最後一道檢查：公開檔案裡不能出現任何套件名稱
for (const r of rows) if (text.includes(`"${r.name}"`) || (r.name.length > 8 && text.includes(r.name))) throw new Error('彙總裡出現了套件名稱，沒有寫出檔案');
writeFileSync(at('./results/summary.json'), text + '\n');
console.log(text);
