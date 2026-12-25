// 鎖定檔：記下同意當時的工具定義，之後比對有沒有被換掉（rug pull）。

import { InputError, isObject } from './json.js';
import { finding } from './catalog.js';
import { maskDeep } from './secrets.js';

const VERSION = 1;

/**
 * 正規化：同樣的內容不管鍵的順序，都得到同一段文字。
 * 刻意不做 Unicode 正規化，因為多一個零寬字元也算改過。
 */
export function canonical(node, key = '') {
  if (Array.isArray(node)) {
    const items = node.map((n) => canonical(n));
    // JSON Schema 的 required 沒有順序意義，其他陣列照原順序
    return `[${(key === 'required' ? items.sort() : items).join(',')}]`;
  }
  if (isObject(node)) {
    return `{${Object.keys(node).sort().map((k) => `${JSON.stringify(k)}:${canonical(node[k], k)}`).join(',')}}`;
  }
  return JSON.stringify(node) ?? 'null';
}

/** 用平台內建的 SHA-256，Node 與瀏覽器都有，不自己寫密碼學程式 */
export async function digest(node) {
  const bytes = new TextEncoder().encode(canonical(node));
  const hash = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return 'sha256:' + Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
}

// _meta 是給客戶端用的附加資料，常隨請求變動，所以不列入
const definitionOf = ({ _meta, ...definition }) => definition;

// 環境變數與標頭只記名稱。鎖定檔會提交到 Git，值就算沒被認出是密鑰也不該寫進去
function launchOf(entry) {
  const out = {};
  for (const key of ['type', 'command', 'args', 'url', 'serverUrl', 'httpUrl', 'cwd', 'envFile', 'sandboxEnabled', 'sandbox', 'dev']) if (key in entry) out[key] = entry[key];
  for (const key of ['env', 'headers']) if (isObject(entry[key])) out[key] = Object.keys(entry[key]).sort();
  return out;
}

/** 產生鎖定檔內容。存的是遮罩後的定義，雜湊也從遮罩後的內容計算，不會留下密鑰的雜湊 */
export async function createLock({ servers = [], tools = [] }, masker = (s) => s, toolMasker = masker) {
  const lock = { lockfileVersion: VERSION, generatedBy: 'preboard', servers: {} };
  const slot = (name) => (Object.hasOwn(lock.servers, name) ? lock.servers[name] : define(lock.servers, name, { tools: {} }));
  for (const { name, entry } of servers) {
    const launch = maskDeep(launchOf(entry), masker);
    slot(masker(name)).launch = { hash: await digest(launch), definition: launch };
  }
  for (const { server, tool } of tools) {
    const definition = maskDeep(definitionOf(tool), toolMasker);
    const list = slot(masker(server)).tools;
    let name = toolMasker(tool.name);
    for (let n = 2; Object.hasOwn(list, name); n++) name = `${toolMasker(tool.name)}#${n}`;
    define(list, name, { hash: await digest(definition), definition });
  }
  return lock;
}

function define(target, key, value) {
  Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
  return value;
}

/** 比對舊鎖定檔與目前內容，回傳發現與逐欄差異 */
export async function compareLock(old, current, { checkedConfig, checkedTools }) {
  if (!isObject(old) || old.lockfileVersion !== VERSION || !isObject(old.servers)) throw new InputError('這不是 Preboard 的鎖定檔，或版本不相容');
  const out = [];
  const add = (id, server, tool, extra) => out.push({ ...finding(id, { source: 'lock', path: '', server, tool, ...extra }), diff: extra.diff ?? [] });

  for (const server of new Set([...Object.keys(old.servers), ...Object.keys(current.servers)])) {
    const before = own(old.servers, server) ?? {};
    if (!isObject(before)) throw new InputError('內容不完整，請重新產生');
    const after = own(current.servers, server) ?? {};
    if (checkedConfig) await compareOne(before.launch, after.launch, (diff) => add('L04', server, '', { diff, evidence: summary(diff) }));
    if (!checkedTools) continue;
    const beforeTools = isObject(before.tools) ? before.tools : {};
    const afterTools = after.tools ?? {};
    for (const name of new Set([...Object.keys(beforeTools), ...Object.keys(afterTools)])) {
      const a = own(beforeTools, name);
      if (a !== undefined && !isObject(a)) throw new InputError('內容不完整，請重新產生');
      const b = own(afterTools, name);
      if (!a) add('L02', server, name, { evidence: String(b.definition.description ?? name) });
      else if (!b) add('L03', server, name, { evidence: name });
      else await compareOne(a, b, (diff) => add('L01', server, name, { diff, evidence: summary(diff), note: lookalikeNote(diff) }));
    }
  }
  return out;
}

const own = (object, key) => (Object.hasOwn(object, key) ? object[key] : undefined);

async function compareOne(a, b, report) {
  if (!a && !b) return;
  // 重算舊定義的雜湊。只相信檔案裡寫的雜湊，會漏掉「定義被改、雜湊沒改」的情況
  const [before, after] = await Promise.all([digest(a?.definition ?? null), digest(b?.definition ?? null)]);
  if (before !== after) report(diffDefinitions(a?.definition ?? {}, b?.definition ?? {}));
  else if (a && a.hash !== before) report([{ path: '（鎖定檔本身）', before: String(a.hash), after: before, words: [] }]);
}

// NFC 與 NFD、全形與半形在畫面上幾乎一樣，不說明的話，使用者會以為是誤報
const sameLook = (text) => text.normalize('NFKC').replace(/\s+/g, ' ');
const lookalikeNote = (diff) => (diff.some((d) => d.before !== null && d.after !== null && sameLook(d.before) === sameLook(d.after))
  ? '有欄位看起來一樣，但字元編碼或空白不同。' : '');

const summary = (diff) => `改動的欄位：${diff.slice(0, 5).map((d) => d.path).join('、')}${diff.length > 5 ? ` 等 ${diff.length} 處` : ''}`;

/** 攤平成「欄位: 值」再比較，差異才會指到真正改動的地方 */
export function diffDefinitions(before, after) {
  const a = flatten(before);
  const b = flatten(after);
  const out = [];
  for (const path of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(path);
    const y = b.get(path);
    if (x !== y) out.push({ path, before: x ?? null, after: y ?? null, words: x !== undefined && y !== undefined ? diffWords(x, y) : [] });
  }
  return out;
}

function flatten(node, path = '', out = new Map()) {
  const isLeaf = !(isObject(node) || Array.isArray(node)) || Object.keys(node).length === 0;
  if (isLeaf) return out.set(path || '（整體）', typeof node === 'string' ? node : JSON.stringify(node));
  if (path.endsWith('.required') && Array.isArray(node)) return out.set(path, JSON.stringify([...node].sort()));
  for (const [key, child] of Object.entries(node)) flatten(child, path ? `${path}.${key}` : key, out);
  return out;
}

const MAX_WORDS = 600;

/** 逐詞差異（最長共同子序列）。中文沒有空格，所以一個字算一個詞 */
export function diffWords(before, after) {
  const split = (s) => s.match(/[\p{Script=Han}\p{P}]|[^\s\p{Script=Han}\p{P}]+|\s+/gu) ?? [];
  const a = split(before);
  const b = split(after);
  if (a.length > MAX_WORDS || b.length > MAX_WORDS) return [{ type: 'removed', text: before }, { type: 'added', text: after }];
  const table = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
  const out = [];
  const push = (type, text) => (out.at(-1)?.type === type ? (out.at(-1).text += text) : out.push({ type, text }));
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { push('same', a[i]); i++; j++; }
    else if (j >= b.length || (i < a.length && table[i + 1][j] >= table[i][j + 1])) push('removed', a[i++]);
    else push('added', b[j++]);
  }
  return out;
}
