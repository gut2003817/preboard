// 第二步：從凍結的壓縮檔靜態取出工具與能力跡象。只在記憶體解壓，不執行任何程式。
// 用法：node --max-old-space-size=4000 eval/realworld/extract.mjs main|confirm [快取資料夾]
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readTarball } from '../../src/inspect/tar.js';
import { readPackage, readmeConfigs } from '../../src/inspect/package.js';
import { verifyIntegrity } from '../../src/inspect/registry.js';

const suffix = process.argv[2] === 'confirm' ? '-confirm' : '';
const CACHE = process.argv[3] ?? '/tmp/mcp-work/realworld';
const at = (p) => new URL(p, import.meta.url);
const frozen = readFileSync(at(`./private/sample${suffix}.json`), 'utf8');
const sha = (t) => createHash('sha256').update(t).digest('hex');
if (sha(frozen) !== readFileSync(at(`./sample${suffix}.sha256`), 'utf8').trim()) throw new Error('樣本清單和凍結時不同');

const rows = [];
for (const s of JSON.parse(frozen).sample) {
  const row = { id: s.id, set: s.set, stratum: s.stratum, weekly: s.weekly };
  try {
    const data = readFileSync(join(CACHE, s.id, 'package.tgz'));
    await verifyIntegrity(data, s.dist);
    const tar = await readTarball(data);
    const p = readPackage(tar);
    Object.assign(row, { name: p.name, version: p.version, tools: p.tools, variants: p.variants, unresolved: p.unresolved, signals: p.signals, install: p.install, env: p.env.length, unsafe: p.unsafe, blind: p.blind, configs: readmeConfigs(tar.files) });
  } catch (error) { row.error = `${error.name}: ${error.message}`; row.name = s.name; }
  rows.push(row);
}
const source = createHash('sha256');
for (const f of readdirSync(at('../../src/inspect/')).sort()) source.update(readFileSync(at(`../../src/inspect/${f}`)));
writeFileSync(at(`./private/extracted${suffix}.json`), JSON.stringify({ ranAt: new Date().toISOString(), extractorSha256: source.digest('hex'), rows }));

// 畫面只印彙總，保留組的內容不會被看到
for (const set of suffix ? ['confirm'] : ['dev', 'holdout']) {
  const mine = rows.filter((r) => r.set === set);
  const got = mine.filter((r) => r.tools?.length);
  const tools = got.flatMap((r) => r.tools);
  console.log(set, { packages: mine.length, errors: mine.filter((r) => r.error).length, withTools: got.length, withDescriptions: mine.filter((r) => r.tools?.some((t) => t.tool.description)).length, tools: tools.length, described: tools.filter((t) => t.tool.description).length, withSchema: tools.filter((t) => t.tool.inputSchema).length, annotated: tools.filter((t) => t.tool.annotations).length, configs: mine.reduce((n, r) => n + (r.configs?.length ?? 0), 0) });
}
