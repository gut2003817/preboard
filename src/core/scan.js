// 對外的唯一入口：輸入文字，輸出已遮罩的報告。命令列與網頁都只呼叫這裡。

import { InputError, lineAt, parseJson, pointer, wrapFragment } from './json.js';
import { checkConfig, readServers } from './config-rules.js';
import { capabilities, checkTools, readTools } from './tool-rules.js';
import { finding, SEVERITIES } from './catalog.js';
import { createMasker, findSecrets, maskDeep, maskLoose, maskTokens } from './secrets.js';
import { compareLock, createLock } from './lock.js';
import { clip, visible } from './text.js';

export const NO_FINDINGS = '沒有發現已知問題。這不代表沒有風險，伺服器實際做什麼要另外確認。';
const MAX_INPUT = 5_000_000;
const MAX_SECRETS = 500;

/**
 * @param {{config?: string, tools?: {text: string, server?: string}[], lock?: string}} input 全部是使用者貼上的原文
 */
export async function scan({ config = '', tools = [], lock = '' }) {
  const findings = [];
  const lines = new Map();
  let servers = [];
  let secrets = [];

  if (config.trim()) {
    config = wrapFragment(config);
    const parsed = parse(config, '設定檔');
    servers = wrap('設定檔', () => readServers(parsed.value));
    secrets = findSecrets(parsed.value, { overwritten: parsed.overwritten });
    findings.push(...checkConfig(servers, secrets, parsed.duplicates));
    lines.set('config', { text: config, positions: parsed.positions });
  }

  const items = [];
  const toolSecrets = [];
  // 保留原本的順序編號，SARIF 才會指到正確的檔案
  const sources = tools.map((t, input) => ({ ...t, input })).filter((t) => t.text.trim());
  sources.forEach(({ text, server, input: i }) => {
    const parsed = parse(text, '工具清單');
    // 只有一個伺服器時不必請使用者再填一次名稱
    const name = server || (servers.length === 1 ? servers[0].name : '');
    const read = wrap('工具清單', () => readTools(parsed.value, name));
    // 記住來自第幾份輸入，之後才能對回正確的檔案與行號
    items.push(...read.tools.map((t) => ({ ...t, input: i })));
    for (const { tool, path, server: owner } of read.tools) {
      const inTool = findSecrets(tool, { prose: true });
      toolSecrets.push(...inTool);
      // 遮罩只留長度，鎖定檔看不出同長度的替換，所以有這種內容就要說
      if (inTool.length) findings.push({ ...finding('C04', { source: 'tools', path: pointer([...path, ...inTool[0].path]), server: owner, tool: tool.name, evidence: [...new Set(inTool.map((s) => s.label))].join('、'), note: '工具定義裡有像密鑰的內容。鎖定檔只記它的長度，換成一樣長的內容會看不出來。' }), input: i });
    }
    if (read.partial) findings.push({ ...finding('T10', { source: 'tools', path: '', server: name }), input: i });
    if (parsed.duplicates.length) findings.push(...parsed.duplicates.map((path) => ({ ...finding('C12', { source: 'tools', path, server: name, evidence: path }), input: i })));
    lines.set(`tools${i}`, { text, positions: parsed.positions });
  });
  if (!config.trim() && !sources.length) throw new InputError('還沒有內容。請貼上設定檔或工具清單');

  if (secrets.length + toolSecrets.length > MAX_SECRETS) throw new InputError(`像密鑰的內容超過 ${MAX_SECRETS} 個，請分批檢查`);
  const masker = createMasker([...secrets, ...toolSecrets]);
  const toolMasker = createMasker([...secrets, ...toolSecrets], { prose: true });

  // 規則會把文字轉小寫再截短，截短後就對不回原本的密鑰，所以要先遮罩再檢查。
  // 所有來源的工具放在一起，才看得到跨伺服器的混淆
  findings.push(...checkTools(items.map((item) => ({ ...item, tool: maskDeep(item.tool, toolMasker) }))));

  const inventory = summarize(servers, items);
  const allCaps = new Set(inventory.flatMap((s) => s.capabilities));
  if (['read', 'web', 'send'].every((c) => allCaps.has(c))) findings.push(finding('X01', { source: items.length ? 'tools' : 'config', path: '' }));

  const newLock = await createLock({ servers, tools: items }, masker, toolMasker);
  if (lock.trim()) {
    const parsed = parse(lock, '鎖定檔');
    // 鎖定檔可能被手動改過，裡面的密鑰也不能印出來
    const lockMasker = createMasker(findSecrets(parsed.value, { overwritten: parsed.overwritten }).slice(0, MAX_SECRETS));
    try {
      const changes = await compareLock(parsed.value, newLock, { checkedConfig: Boolean(config.trim()), checkedTools: sources.length > 0 });
      findings.push(...changes.map((f) => ({ ...f, evidence: lockMasker(f.evidence), diff: maskDeep(f.diff, lockMasker) })));
    } catch (error) {
      if (error instanceof InputError) throw new InputError(`鎖定檔：${error.message}`);
      throw error;
    }
  }

  const clean = (text, max = 300) => clip(visible(masker(text)), max);
  const report = findings.map((f) => finish(f, lines, clean));
  report.sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || a.id.localeCompare(b.id));
  const counts = Object.fromEntries(SEVERITIES.map((s) => [s, report.filter((f) => f.severity === s).length]));
  return {
    findings: report,
    counts,
    message: report.length ? '' : NO_FINDINGS,
    servers: inventory.map((s) => ({ ...s, name: clean(s.name, 80), tools: s.tools.map((t) => ({ name: clean(t.name, 80), capabilities: t.capabilities })) })),
    lock: newLock,
  };
}

function finish(f, lines, clean) {
  const source = lines.get(f.where.source === 'tools' ? `tools${f.input ?? 0}` : f.where.source);
  const offset = source?.positions.get(f.where.path);
  return {
    id: f.id, severity: f.severity, title: f.title, why: f.why, fix: f.fix,
    evidence: clean(f.evidence), note: clean(f.note),
    where: { source: f.where.source, input: f.input ?? 0, path: clean(f.where.path), server: clean(f.where.server, 80), tool: clean(f.where.tool, 80), line: offset === undefined ? 1 : lineAt(source.text, offset) },
    ...(f.diff ? { diff: f.diff.map((d) => ({ path: clean(d.path), before: d.before === null ? null : clean(d.before, 2000), after: d.after === null ? null : clean(d.after, 2000), words: d.words.map((w) => ({ type: w.type, text: clean(w.text, 2000) })) })) } : {}),
  };
}

function summarize(servers, items) {
  const map = new Map(servers.map((s) => [s.name, { name: s.name, remote: typeof s.entry.url === 'string', tools: [] }]));
  for (const { server, tool } of items) {
    if (!map.has(server)) map.set(server, { name: server, remote: false, tools: [] });
    map.get(server).tools.push({ name: tool.name, capabilities: capabilities(tool) });
  }
  return [...map.values()].map((s) => ({ ...s, capabilities: [...new Set(s.tools.flatMap((t) => t.capabilities))] }));
}

function parse(text, label) {
  if (text.length > MAX_INPUT) throw new InputError(`${label}太大了，上限是 5 MB`);
  return wrap(label, () => parseJson(text));
}

function wrap(label, run) {
  try {
    return run();
  } catch (error) {
    // 錯誤訊息可能引用輸入內容，所以也要處理
    if (error instanceof InputError) throw new InputError(`${label}：${visible(maskLoose(error.message))}`);
    throw error;
  }
}

/**
 * 給網頁用：把文字框裡的密鑰換成遮罩。遮罩後再檢查一次，仍會得到同樣的提醒。
 * 工具清單與鎖定檔要傳 prose，否則寬鬆的規則會連寫給模型的命令一起遮掉，檢查就看不到了
 */
export function maskText(text, options) {
  try {
    const whole = wrapFragment(text);
    const out = maskTokens(whole, parseJson(whole), options);
    return whole === text ? out : out.slice(1, -2);
  } catch {
    return maskLoose(text);
  }
}
