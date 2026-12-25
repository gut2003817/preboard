// 第三步：對同一批工具跑規則。
//   node eval/realworld/run.mjs baseline dev|holdout   改規則之前的版本（baseline-core/ 是當時的原始碼）
//   node eval/realworld/run.mjs current dev            現在的規則，可以重複跑
//   node eval/realworld/run.mjs current holdout        規則定案後只跑一次，結果檔存在就拒絕
//   node eval/realworld/run.mjs current confirm        看過保留組又改規則後，用全新樣本再驗一次，也只跑一次
// 畫面只印數量。逐筆內容含套件名稱，寫在 private/，不進 Git。
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';

const [version, set] = process.argv.slice(2);
const at = (p) => new URL(p, import.meta.url);
const core = { baseline: './baseline-core/', current: '../../src/core/' }[version];
if (!core || !['dev', 'holdout', 'confirm'].includes(set)) throw new Error('用法：run.mjs baseline|current dev|holdout');
const output = at(`./private/hits-${version}-${set}.json`);
if (set !== 'dev' && existsSync(output)) { console.error('這一組已經跑過，不會重跑'); process.exit(1); }

const { scan } = await import(new URL(`${core}scan.js`, import.meta.url));
const { rows } = JSON.parse(readFileSync(at(set === 'confirm' ? './private/extracted-confirm.json' : './private/extracted.json'), 'utf8'));
const hits = [];
const errors = [];
const keep = (r, f, extra) => hits.push({ pkg: r.name, rule: f.id, severity: f.severity, tool: f.where.tool, path: f.where.path, evidence: f.evidence, note: f.note, ...extra });
for (const r of rows.filter((x) => x.set === set)) {
  if (r.tools?.length) {
    // 同名但描述不同的版本先不算，免得同一個工具算兩次
    for (let i = 0; i < r.tools.length; i += 400) {
      const tools = r.tools.slice(i, i + 400).map((t) => t.tool);
      try { for (const f of (await scan({ tools: [{ text: JSON.stringify({ tools }), server: 'subject' }] })).findings) keep(r, f, { kind: 'tool', description: tools.find((t) => t.name === f.where.tool)?.description }); } catch (e) { errors.push([r.name, e.message]); }
    }
  }
  for (const config of r.configs ?? []) {
    try { for (const f of (await scan({ config })).findings) keep(r, f, { kind: 'config' }); } catch (e) { errors.push([r.name, `README 設定：${e.message}`]); }
  }
}
const source = createHash('sha256');
for (const f of readdirSync(at(core)).sort()) source.update(readFileSync(new URL(f, at(core))));
writeFileSync(output, JSON.stringify({ version, set, ranAt: new Date().toISOString(), coreSha256: source.digest('hex'), errors, hits }, null, 1));
for (const kind of ['tool', 'config']) {
  const mine = hits.filter((h) => h.kind === kind);
  const alerts = mine.filter((h) => ['high', 'medium'].includes(h.severity));
  const count = (list) => Object.fromEntries(Object.entries(Object.groupBy(list, (h) => `${h.rule}:${h.severity}`)).map(([k, v]) => [k, v.length]).sort());
  console.log(version, set, kind, { alerts: alerts.length, packages: new Set(alerts.map((h) => h.pkg)).size, byRule: count(mine) });
}
console.log('讀不懂', errors.length);
