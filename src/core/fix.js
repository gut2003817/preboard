// 產生修正後的設定檔。原則是只改有把握的地方：
//   鎖版本、把密鑰換成環境變數引用。其他像資料夾範圍、容器權限只給建議，因為正確答案只有使用者知道。
// 直接在原文的位置上替換，所以排版、註解與鍵的順序都不會變。

import { InputError, parseJson, pointer, wrapFragment } from './json.js';
import { checkConfig, findPackage, readServers, runnerPackage, splitCommand } from './config-rules.js';
import { createMasker, findSecrets, maskLoose, maskTokens } from './secrets.js';
import { visible } from './text.js';

/** 不同客戶端的環境變數寫法不同，寫錯就只是一段普通文字 */
export const ENV_STYLES = { plain: (name) => `\${${name}}`, env: (name) => `\${env:${name}}` };
export const VERSION_BLANK = '<請填版本>';

const FIXABLE = new Set(['C01', 'C04']);

/** 哪些套件還沒鎖版本。命令列可以拿這份清單去查，網頁則讓使用者自己填 */
export function unpinnedPackages(text) {
  const { servers } = read(text);
  const out = new Map();
  for (const { entry } of servers) {
    const pkg = locate(entry);
    if (pkg?.kind) out.set(pkg.key, { key: pkg.key, kind: pkg.kind, name: pkg.bare, wanted: pkg.wanted });
  }
  return [...out.values()];
}

/** 設定檔會執行的 npm 套件，鎖了版本的也算。網頁用這份清單讓人逐個拆開來看 */
export function npmPackages(text) {
  const names = read(text).servers.map(({ entry }) => runnerPackage(startTokens(entry))).filter((p) => p?.kind === 'npm' && /^(?:@[\w.~-]+\/)?[\w.~-]+(?:@[\w.+-]+)?$/.test(p.name)).map((p) => p.name);
  return [...new Set(names)];
}

/**
 * @param {string} text 設定檔原文，可以是已經遮罩過的
 * @param {{versions?: Record<string, string>, envStyle?: 'plain'|'env'}} options versions 的鍵是 unpinnedPackages 給的 key
 * @returns {{text: string, changes: object[], advice: object[], variables: string[], blanks: number}}
 */
export function fixConfig(text, { versions = {}, envStyle = 'plain' } = {}) {
  const { whole, parsed, servers } = read(text);
  const secrets = findSecrets(parsed.value, { overwritten: parsed.overwritten });
  const hide = createMasker(secrets);
  const reference = ENV_STYLES[envStyle] ?? ENV_STYLES.plain;
  const tokens = new Map(parsed.tokens.filter((t) => !t.isKey).map((t) => [t.path, t]));
  const edited = new Map();
  const changes = [];
  const current = (at) => edited.get(at) ?? tokens.get(at)?.value;
  const serverOf = (path) => servers.find((s) => s.path.every((part, i) => part === path[i]));
  let blanks = 0;

  // 先鎖版本，再換密鑰。兩者可能在同一格
  for (const { name, entry, path } of servers) {
    const pkg = locate(entry);
    if (!pkg?.kind) continue;
    const at = pointer([...path, ...pkg.sub]);
    const value = current(at);
    if (value === undefined) continue;
    const version = cleanVersion(versions[pkg.key]);
    if (!version) blanks++;
    const pinned = pkg.kind === 'python' ? `${pkg.bare}==${version || VERSION_BLANK}` : `${pkg.bare}@${version || VERSION_BLANK}`;
    const start = pkg.sub[0] === 'args' ? value.lastIndexOf(pkg.name) : value.search(new RegExp(`(?<=^|[\\s=])${escape(pkg.name)}(?=\\s|$)`));
    if (start < 0) continue;
    const after = value.slice(0, start) + pinned + value.slice(start + pkg.name.length);
    edited.set(at, after);
    changes.push({ kind: 'pin', key: pkg.key, server: name, path: at, before: hide(value), after: hide(after), title: '鎖定版本', note: version ? '版本只是固定下來，不代表這個版本已經檢查過。' : `這裡沒有連網，查不到版本。填好之前這個伺服器啟動不了。` });
  }

  const names = new Map();
  for (const secret of secrets) {
    const at = pointer(secret.path);
    const value = current(at);
    if (value === undefined || !value.includes(secret.raw)) continue;
    const server = serverOf(secret.path);
    const variable = variableName(secret, server?.name ?? '', value, names);
    const after = value.split(secret.raw).join(reference(variable));
    edited.set(at, after);
    changes.push({ kind: 'secret', server: server?.name ?? '', path: at, before: hide(value), after: hide(after), title: '密鑰改成環境變數', note: `啟動客戶端前要先設定 ${variable}。這把密鑰如果已經分享或提交過，請撤銷重發。`, variable });
  }

  let out = '';
  let at = 0;
  for (const [path, token] of tokens) {
    if (!edited.has(path)) continue;
    out += whole.slice(at, token.start) + JSON.stringify(edited.get(path));
    at = token.end;
  }
  out += whole.slice(at);
  if (whole !== text) out = out.slice(1, -2);

  // 改壞設定檔比不改更糟，所以交出去之前再讀一次
  readServers(parseJson(wrapFragment(out)).value);

  const changed = new Set(changes.map((c) => c.path));
  const advice = checkConfig(servers, secrets, parsed.duplicates)
    .filter((f) => !FIXABLE.has(f.id) || ![...changed].some((p) => p === f.where.path || p.startsWith(`${f.where.path}/`)))
    .map((f) => ({ id: f.id, severity: f.severity, server: visible(hide(f.where.server)), title: f.title, evidence: visible(hide(f.evidence)), fix: f.fix, path: f.where.path }));
  return {
    text: out,
    changes: changes.map((c) => ({ ...c, server: visible(hide(c.server)), before: visible(c.before), after: visible(c.after) })),
    advice, variables: [...new Set(names.values())], blanks,
  };
}

function read(text) {
  if (!text.trim()) throw new InputError('還沒有設定檔');
  const whole = wrapFragment(text);
  const parsed = parseJson(whole);
  return { whole, parsed, servers: readServers(parsed.value) };
}

// 找出套件名稱寫在哪一格。經過 shell 的整段指令不改，免得動到引號
const argsOf = (entry) => (Array.isArray(entry.args) ? entry.args.map(String) : []);

// Windows 常寫成 cmd /c npx …，拿掉外面那層
function startTokens(entry) {
  if (typeof entry.command !== 'string' || !entry.command) return [];
  const tokens = splitCommand(entry.command, argsOf(entry));
  return /^cmd(?:\.exe)?$/i.test(tokens[0]) && /^\/c$/i.test(tokens[1] ?? '') ? tokens.slice(2) : tokens;
}

function locate(entry) {
  const args = argsOf(entry);
  const pkg = findPackage(startTokens(entry));
  if (!pkg?.kind || /[<>${}]/.test(pkg.name)) return null;
  const index = args.findIndex((a) => a === pkg.name || a.endsWith(`=${pkg.name}`));
  const sub = index >= 0 ? ['args', index] : ['command'];
  const [, bare, wanted = ''] = /^(@?[^@=<>~!^]+)(?:@|[=<>~!^]=?)?(.*)$/.exec(pkg.name) ?? [];
  if (!bare) return null;
  return { ...pkg, sub, bare, wanted, key: `${pkg.kind}:${pkg.name}` };
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const cleanVersion = (v) => (typeof v === 'string' && /^\d+(?:\.\d+)+[\w.+-]{0,60}$/.test(v.trim()) ? v.trim() : '');

function variableName(secret, server, value, names) {
  if (names.has(secret.raw)) return names.get(secret.raw);
  const parent = secret.path.at(-2);
  const key = secret.path.at(-1);
  // env 底下本來就有名字，直接沿用最不會搞混
  const label = /^參數 (\S+) 的值$/.exec(secret.label)?.[1];
  const base = parent === 'env' && typeof key === 'string' && !label ? key : `${server}_${label ?? (typeof key === 'string' ? key : 'secret')}`;
  let name = base.normalize('NFKD').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase() || 'MCP_SECRET';
  if (/^\d/.test(name)) name = `MCP_${name}`;
  const taken = new Set(names.values());
  let unique = name;
  for (let n = 2; taken.has(unique); n++) unique = `${name}_${n}`;
  names.set(secret.raw, unique);
  return unique;
}

/** 要顯示在畫面或寫成檔案時，沒被換掉的密鑰（例如藏在註解裡的）也遮起來 */
export function maskFixed(text) {
  const whole = wrapFragment(text);
  try {
    const out = maskTokens(whole, parseJson(whole));
    return whole === text ? out : out.slice(1, -2);
  } catch { return maskLoose(text); }
}
