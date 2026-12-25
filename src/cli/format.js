// 給人看的終端機輸出。報告在 scan() 裡已經遮罩並換掉控制字元，這裡只負責排版。

import { SEVERITY_LABEL } from '../core/catalog.js';
import { CAPABILITY_LABEL } from '../core/tool-rules.js';
import { verdict } from '../inspect/inspect.js';

const CODES = { high: 31, medium: 33, low: 36, info: 2, bold: 1, dim: 2, added: 32, removed: 31 };

export function formatReport(report, { color = false } = {}) {
  const paint = (name, text) => (color ? `\x1b[${CODES[name]}m${text}\x1b[0m` : text);
  const out = [];
  for (const s of report.servers) {
    const can = s.capabilities.map((c) => CAPABILITY_LABEL[c]).join('、');
    out.push(`${paint('bold', `伺服器 ${s.name || '（未命名）'}`)}  ${s.tools.length ? `${s.tools.length} 個工具。從描述推測可以：${can || '看不出來'}` : '沒有工具清單，只檢查了設定'}`);
  }
  out.push('');
  if (report.message) return [...out, report.message].join('\n');

  out.push(...findingLines(report.findings, paint));
  const { high, medium, low, info } = report.counts;
  out.push(`共 ${report.findings.length} 項：高 ${high}、中 ${medium}、低 ${low}、提示 ${info}。沒列出來的不代表沒有風險。`);
  return out.join('\n');
}

function findingLines(findings, paint) {
  const out = [];
  for (const f of findings) {
    const who = [f.where.server, f.where.tool].filter(Boolean).join(' / ');
    out.push(`${paint(f.severity, `[${SEVERITY_LABEL[f.severity]}]`)} ${f.id} ${paint('bold', f.title)}${who ? `  ${who}` : ''}`);
    if (f.evidence) out.push(`    證據  ${f.evidence}`);
    if (f.where.path) out.push(paint('dim', `    位置  ${f.where.path}${f.where.path.startsWith('/') ? `（第 ${f.where.line} 行）` : ''}`));
    if (f.note) out.push(`    補充  ${f.note}`);
    out.push(`    原因  ${f.why}`, `    處理  ${f.fix}`);
    for (const d of f.diff ?? []) out.push(`    差異  ${d.path}`, ...diffLines(d, paint));
    out.push('');
  }
  return out;
}

const some = (list, max) => (list.length > max ? `${list.slice(0, max).join('、')}，另有 ${list.length - max} 個` : list.join('、'));

/** 登機證：先給結論，再列行李與看不到的事 */
export function formatPass(pass, { color = false } = {}) {
  const paint = (name, text) => (color ? `\x1b[${CODES[name]}m${text}\x1b[0m` : text);
  const rule = '─'.repeat(56);
  const row = (label, text) => `${label.padEnd(4, '　')}  ${text}`;
  const { high, medium, low, info } = pass.counts;
  const out = [
    paint('bold', `登機證  ${pass.name}@${pass.version}`), rule,
    row('結論', paint(high ? 'high' : medium || low ? 'medium' : 'bold', verdict(pass.counts))),
    row('安檢', `高 ${high}、中 ${medium}、低 ${low}、提示 ${info}`),
    row('來源', `${pass.source.label}${pass.source.kind === 'npm' ? '，雜湊相符' : ''}，${pass.fileCount} 個檔案`),
    row('工具', pass.tools.length ? `${pass.tools.length} 個：${some(pass.tools.map((t) => t.name), 8)}` : '找不到'),
    rule, paint('bold', '行李（程式碼裡出現的能力）'),
  ];
  for (const s of pass.signals) out.push(s.found ? `  有      ${s.label}${s.first ? paint('dim', `  ${s.first}${s.count > 1 ? `，共 ${s.count} 處` : ''}`) : ''}` : paint('dim', `  沒看到  ${s.label}`));
  if (pass.env.length) out.push(row('  變數', some(pass.env, 10)));
  if (pass.hosts.length) out.push(row('  網址', `${some(pass.hosts, 8)}（出現在程式裡，不代表會連）`));
  out.push(rule, paint('bold', '這次看不到的事'), ...pass.unseen.map((u) => `  ${u.text}`), rule, '');
  out.push(...findingLines(pass.findings, paint));
  out.push('沒有安裝、沒有執行這個套件。以上只來自讀程式碼。');
  return out.join('\n');
}

export function formatFix(result, { color = false } = {}) {
  const paint = (name, text) => (color ? `\x1b[${CODES[name]}m${text}\x1b[0m` : text);
  const out = [];
  result.changes.forEach((c) => out.push(`${paint('bold', c.title)}  ${c.server}`, paint('removed', `  - ${c.before}`), paint('added', `  + ${c.after}`), `    ${c.note}`, ''));
  if (!result.changes.length) out.push('沒有可以自動修的地方。', '');
  if (result.advice.length) out.push(paint('bold', '這些要你自己決定，沒有改'), ...result.advice.map((a) => `  ${[a.server, a.title].filter(Boolean).join(' ')}${a.evidence ? `（${a.evidence}）` : ''}：${a.fix}`), '');
  if (result.variables.length) out.push(`要先設定的環境變數：${result.variables.join('、')}`);
  if (result.blanks) out.push(`還有 ${result.blanks} 個版本要填。`);
  return out.join('\n');
}

function diffLines(d, paint) {
  if (d.before === null) return [paint('added', `      + ${d.after}`)];
  if (d.after === null) return [paint('removed', `      - ${d.before}`)];
  const side = (skip, mark) => d.words.filter((w) => w.type !== skip).map((w) => (w.type === 'same' ? w.text : `${mark[0]}${w.text}${mark[1]}`)).join('');
  if (!d.words.length) return [paint('removed', `      - ${d.before}`), paint('added', `      + ${d.after}`)];
  return [paint('removed', `      - ${side('added', '[]')}`), paint('added', `      + ${side('removed', '{}')}`)];
}
