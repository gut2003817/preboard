// 第一步：用固定條件選出公開的 MCP 伺服器套件，下載壓縮檔並凍結清單。
// 只下載，不安裝、不執行。清單含有套件名稱，所以寫到不進 Git 的 private/。
// 用法：node eval/realworld/collect.mjs main|confirm [快取資料夾]
//   main 是開發組與保留組。confirm 是改完規則後另外抽的新樣本，作者不和前一批重複
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getJson, getTarball, REGISTRY } from '../../src/inspect/registry.js';

const BATCH = process.argv[2] === 'confirm' ? 'confirm' : 'main';
const CACHE = process.argv[3] ?? '/tmp/mcp-work/realworld';
const PRIVATE = new URL('./private/', import.meta.url);
const FROZEN = new URL(BATCH === 'main' ? 'sample.json' : 'sample-confirm.json', PRIVATE);
if (existsSync(FROZEN)) { console.error('樣本已經凍結，不會重選'); process.exit(1); }

// 熱門與冷門各取一半。只看熱門套件會低估一般使用者可能裝到的東西
const PLAN = {
  query: 'keywords:mcp-server',
  strata: BATCH === 'main' ? [{ name: 'popular', from: 0, pages: 3 }, { name: 'tail', from: 3000, pages: 5 }] : [{ name: 'mid', from: 1000, pages: 3 }, { name: 'deep', from: 5000, pages: 4 }],
  pageSize: 250,
  perStratum: BATCH === 'main' ? 90 : 60,
  maxPerOwner: 2,
  maxUnpacked: 80_000_000,
};
const MCP_LIBRARY = /^@modelcontextprotocol\/|^(?:fastmcp|mcp-framework|xmcp|tmcp|mcp-handler|mcp-use|@mastra\/mcp|muppet)$/;
const sha = (text) => createHash('sha256').update(text).digest('hex');

mkdirSync(CACHE, { recursive: true });
mkdirSync(PRIVATE, { recursive: true });

async function cached(file, load) {
  const path = join(CACHE, file);
  if (existsSync(path)) return readFileSync(path);
  const data = await load();
  writeFileSync(path, data);
  return data;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// 失敗只再試一次，不連續重試
const once = (fn) => async () => { try { return await fn(); } catch { await wait(5000); return fn(); } };

const startedAt = new Date().toISOString();
const owners = new Map();
const seen = new Set();
const excluded = { 沒有執行檔: 0, 沒有用到MCP函式庫: 0, 同一作者太多: 0, 太大: 0, 取得失敗: 0 };
if (BATCH === 'confirm') {
  for (const s of JSON.parse(readFileSync(new URL('sample.json', PRIVATE), 'utf8')).sample) { seen.add(s.name); owners.set(s.owner, PLAN.maxPerOwner); }
}
const sample = [];
const totals = {};

for (const stratum of PLAN.strata) {
  const candidates = [];
  for (let page = 0; page < stratum.pages; page++) {
    const from = stratum.from + page * PLAN.pageSize;
    const url = `${REGISTRY}/-/v1/search?text=${encodeURIComponent(PLAN.query)}&size=${PLAN.pageSize}&from=${from}`;
    const result = JSON.parse(await cached(`search-${from}.json`, once(async () => JSON.stringify(await getJson(url)))));
    totals[stratum.name] = result.total;
    candidates.push(...result.objects.map((o, i) => ({ rank: from + i, name: o.package.name, version: o.package.version, weekly: o.downloads?.weekly ?? 0, owner: o.package.maintainers?.[0]?.username ?? o.package.publisher?.username ?? '' })));
  }
  const chosen = [];
  // 依搜尋排名往下挑，每批三個連線
  for (let i = 0; i < candidates.length && chosen.length < PLAN.perStratum; i += 3) {
    const batch = await Promise.all(candidates.slice(i, i + 3).map(async (c) => {
      if (seen.has(c.name)) return null;
      seen.add(c.name);
      try {
        const manifest = JSON.parse(await cached(`manifest-${sha(`${c.name}@${c.version}`).slice(0, 24)}.json`, once(async () => JSON.stringify(await getJson(`${REGISTRY}/${c.name.replace('/', '%2f')}/${c.version}`)))));
        return { ...c, manifest };
      } catch { excluded.取得失敗++; return null; }
    }));
    for (const item of batch) {
      if (!item || chosen.length >= PLAN.perStratum) continue;
      const { manifest: m, ...c } = item;
      const libraries = Object.keys({ ...m.dependencies, ...m.devDependencies, ...m.peerDependencies });
      if (!m.bin || !Object.keys(m.bin).length) { excluded.沒有執行檔++; continue; }
      if (!libraries.some((d) => MCP_LIBRARY.test(d))) { excluded.沒有用到MCP函式庫++; continue; }
      if ((owners.get(c.owner) ?? 0) >= PLAN.maxPerOwner) { excluded.同一作者太多++; continue; }
      if ((m.dist.unpackedSize ?? 0) > PLAN.maxUnpacked) { excluded.太大++; continue; }
      owners.set(c.owner, (owners.get(c.owner) ?? 0) + 1);
      chosen.push({ ...c, stratum: stratum.name, dist: { tarball: m.dist.tarball, integrity: m.dist.integrity, shasum: m.dist.shasum, unpackedSize: m.dist.unpackedSize } });
    }
  }
  sample.push(...chosen);
  console.log(stratum.name, chosen.length);
}

const kept = [];
for (let i = 0; i < sample.length; i += 3) {
  await Promise.all(sample.slice(i, i + 3).map(async (s) => {
    // 每個套件一個自己的資料夾
    const id = sha(`${s.name}@${s.version}`).slice(0, 24);
    mkdirSync(join(CACHE, id), { recursive: true });
    try {
      await cached(`${id}/package.tgz`, once(() => getTarball({ dist: s.dist })));
      // 用作者決定組別，同一個作者的套件不會同時出現在兩組
      kept.push({ id, set: BATCH === 'confirm' ? 'confirm' : parseInt(sha(`split-1:${s.owner}`).slice(0, 8), 16) % 2 ? 'holdout' : 'dev', ...s });
    } catch (error) { excluded.取得失敗++; console.error('下載失敗', error.message); }
  }));
}
kept.sort((a, b) => a.stratum.localeCompare(b.stratum) || a.rank - b.rank);
const frozen = JSON.stringify({ startedAt, frozenAt: new Date().toISOString(), plan: PLAN, totals, excluded, sample: kept }, null, 2);
writeFileSync(FROZEN, frozen);
writeFileSync(new URL(BATCH === 'main' ? './sample.sha256' : './sample-confirm.sha256', import.meta.url), sha(frozen) + '\n');
console.log(kept.length, excluded, sha(frozen));
