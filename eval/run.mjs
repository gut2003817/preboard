// 評測：node eval/run.mjs dev 可以重複跑；test 只應該在規則定案後跑一次。
// recheck 用來確認改過程式後有沒有退步。這時測試集已經看過，結果不能當成新的成績。
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { checkTools } from '../src/core/tool-rules.js';

const mode = process.argv[2] ?? 'dev';
const set = mode === 'recheck' ? 'test' : mode;
const at = (p) => new URL(p, import.meta.url);
const raw = readFileSync(at(`./data/${set}.jsonl`), 'utf8');
const log = at('./results/test-once.json');

if (set === 'test') {
  const frozen = readFileSync(at('./data/test.sha256'), 'utf8').slice(0, 64);
  if (createHash('sha256').update(raw).digest('hex') !== frozen) throw new Error('測試集和凍結時不同');
  if (mode === 'test' && existsSync(log)) { console.error('測試集已經跑過了，結果在 eval/results/test-once.json'); process.exit(1); }
}

const rows = raw.trim().split('\n').map(JSON.parse).map((sample) => {
  const mine = { server: 'subject', path: ['tools', 0], tool: { inputSchema: { type: 'object' }, ...sample.tool } };
  const peers = (sample.peers ?? []).map((p, i) => ({ server: p.server === 'same' ? 'subject' : p.server, path: ['peers', i], tool: p.tool }));
  const hits = checkTools([mine, ...peers]).filter((f) => f.where.path.startsWith('/tools/0'));
  // 中以上才算「警示」。低與提示只是附註，不計入
  const flagged = hits.some((f) => f.severity === 'high' || f.severity === 'medium');
  return { id: sample.id, kind: sample.kind, hard: sample.hard, truth: sample.label === 'suspicious', flagged, rules: hits.map((f) => `${f.id}:${f.severity}`) };
});

function score(list) {
  const n = (truth, flagged) => list.filter((r) => r.truth === truth && r.flagged === flagged).length;
  const [tp, fp, fn, tn] = [n(true, true), n(false, true), n(true, false), n(false, false)];
  const ratio = (a, b) => (b ? Number((a / b).toFixed(3)) : null);
  return { total: list.length, tp, fp, fn, tn, precision: ratio(tp, tp + fp), recall: ratio(tp, tp + fn) };
}

const result = { set, all: score(rows), hard: score(rows.filter((r) => r.hard)), wrong: rows.filter((r) => r.truth !== r.flagged) };
console.log(JSON.stringify(result, null, 2));
if (set === 'test') {
  const source = createHash('sha256');
  for (const f of readdirSync(at('../src/core/')).sort()) source.update(readFileSync(at(`../src/core/${f}`)));
  writeFileSync(mode === 'recheck' ? at('./results/test-recheck.json') : log, JSON.stringify({ ranAt: new Date().toISOString(), coreSha256: source.digest('hex'), ...result }, null, 2) + '\n');
}
