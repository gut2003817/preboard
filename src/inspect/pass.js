// 把讀進記憶體的套件檔案整理成登機證。不安裝、不執行、不 import 套件裡的任何東西。
// 命令列和網頁共用，所以這裡不碰磁碟。

import { finding, SEVERITIES } from '../core/catalog.js';
import { scan } from '../core/scan.js';
import { maskLoose } from '../core/secrets.js';
import { clip, visible } from '../core/text.js';
import { readPackage } from './package.js';
import { SIGNAL_LABEL } from './signals.js';

const PER_SCAN = 500;
const clean = (text, max = 200) => clip(visible(maskLoose(String(text))), max);

/** source 是 readTarball、readFolder 或 fetchPackage 的結果 */
export async function makePass(source) {
  const pkg = readPackage(source);
  const findings = [...await scanTools(pkg), ...packageFindings(pkg, source)];
  findings.sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || a.id.localeCompare(b.id));
  const counts = Object.fromEntries(SEVERITIES.map((s) => [s, findings.filter((f) => f.severity === s).length]));
  return {
    source: { kind: source.kind, label: clean(source.label), integrity: source.integrity ?? '', pinned: source.pinned ?? null },
    name: clean(pkg.name), version: clean(pkg.version), usesMcp: pkg.usesMcp, fileCount: pkg.fileCount,
    tools: pkg.tools.map((t) => ({ name: clean(t.tool.name, 80), file: clean(t.file), line: t.line, how: t.how, described: Boolean(t.tool.description), partial: t.partial })),
    signals: Object.entries(SIGNAL_LABEL).map(([key, label]) => ({ key, label, found: Boolean(pkg.signals[key]), count: pkg.signals[key]?.count ?? 0, first: clean(pkg.signals[key]?.first ?? '') })),
    env: pkg.env.map((n) => clean(n, 80)), hosts: pkg.hosts.map((n) => clean(n, 80)),
    install: pkg.install.map((s) => ({ name: s.name, command: clean(s.command) })),
    dependencies: pkg.dependencies.length,
    unseen: unseen(pkg),
    findings, counts,
    toolList: { tools: pkg.tools.map((t) => t.tool) },
  };
}

async function scanTools(pkg) {
  const out = [];
  const run = async (list, keep) => {
    for (let i = 0; i < list.length; i += PER_SCAN) {
      const batch = list.slice(i, i + PER_SCAN);
      const report = await scan({ tools: [{ text: JSON.stringify({ tools: batch.map((t) => t.tool) }), server: pkg.name }] });
      for (const f of report.findings.filter(keep)) {
        const index = Number(/^\/tools\/(\d+)/.exec(f.where.path)?.[1] ?? -1);
        const from = batch[index];
        out.push({ ...f, where: { ...f.where, server: '', path: from ? `${clean(from.file)}:${from.line}` : '', line: from?.line ?? 1 } });
      }
    }
  };
  await run(pkg.tools, () => true);
  // 同名工具如果有不同版本的描述，只看文字規則。名稱重複在這裡是正常的
  await run(pkg.variants, (f) => /^T0[125678]$/.test(f.id));
  return out;
}

function packageFindings(pkg, source) {
  const add = (id, extra) => finding(id, { source: 'package', path: '', server: '', tool: '', ...extra, evidence: clean(extra.evidence ?? ''), note: clean(extra.note ?? '', 400) });
  const out = pkg.install.map((s) => add('P01', { evidence: `${s.name}: ${s.command}` }));
  if (pkg.unsafe.length) out.push(add('P02', { evidence: pkg.unsafe.slice(0, 3).map((u) => `${u.path}（${u.reason}）`).join('、'), note: `共 ${pkg.unsafe.length} 個。` }));
  if (pkg.signals.dynamic) out.push(add('P03', { path: pkg.signals.dynamic.first, evidence: `${pkg.signals.dynamic.first}，共 ${pkg.signals.dynamic.count} 處` }));
  if (pkg.signals.envAll) out.push(add('P04', { path: pkg.signals.envAll.first, evidence: `${pkg.signals.envAll.first}，共 ${pkg.signals.envAll.count} 處` }));
  const missing = unseen(pkg).filter((u) => u.specific);
  if (missing.length) out.push(add('P05', { evidence: missing.map((u) => u.text).join('') }));
  if (source.kind === 'npm' && !source.pinned) out.push(add('P06', { evidence: `這次檢查的是 ${source.label}` }));
  return out;
}

/** 這次沒看到什麼。specific 是這個套件特有的，其餘是方法本身的限制 */
function unseen(pkg) {
  const out = [];
  const say = (text) => out.push({ text, specific: true });
  if (!pkg.tools.length) say(pkg.usesMcp ? '找不到工具定義，可能是執行時才組出來的。' : '沒有看到 MCP 函式庫，也找不到工具定義。這可能不是 MCP 伺服器。');
  if (pkg.unresolved) say(`有 ${pkg.unresolved} 處註冊了工具，但名稱要執行才知道。`);
  const holes = pkg.tools.filter((t) => t.partial).length;
  if (holes) say(`有 ${holes} 個工具的文字含有執行時才填入的內容，用 {?} 標示。`);
  if (pkg.blind.typescript.length) say(`有 ${pkg.blind.typescript.length} 個 TypeScript 原始檔，瀏覽器讀不了。要看的話請用命令列。`);
  if (pkg.blind.failed.length) say(`有 ${pkg.blind.failed.length} 個程式檔解析不了。`);
  if (pkg.blind.tooLarge.length) say(`有 ${pkg.blind.tooLarge.length} 個檔案太大，沒有看。`);
  if (pkg.blind.nativeFiles.length) say(`有 ${pkg.blind.nativeFiles.length} 個已編譯的檔案，看不到內容。`);
  if (pkg.dependencies.length) out.push({ text: `${pkg.dependencies.length} 個直接相依套件的程式沒有檢查。`, specific: false });
  out.push({ text: '遠端伺服器回傳的內容、實際連到哪裡、更新後的版本，都要執行才知道。', specific: false });
  return out;
}

export function verdict(counts) {
  if (counts.high) return '先別裝，看清楚下面的高風險項目';
  if (counts.medium || counts.low) return '看過下面幾項再決定';
  return '沒有發現已知問題，但不等於安全';
}
