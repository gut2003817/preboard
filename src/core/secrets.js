// 找出寫死在設定裡的密鑰，並負責遮罩。
// 遮罩不保留任何原始字元，連開頭幾碼都不顯示，只留種類與長度。

import { isObject, pointer } from './json.js';

// (?<![\w-]) 讓比對只從一個詞的開頭開始。用 \b 的話，sk-sk-sk- 這種字串每一段都會重掃一次
const FORMATS = [
  ['GitHub token', /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g],
  ['Anthropic 金鑰', /(?<![\w-])sk-ant-[A-Za-z0-9_-]{16,}/g],
  ['sk- 開頭的 API 金鑰', /(?<![\w-])sk-(?!ant-)[A-Za-z0-9_-]{20,}/g],
  ['Stripe 金鑰', /(?<![A-Za-z0-9])[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/g],
  ['AWS 存取金鑰', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ['Slack token', /(?<![\w-])xox[abeprs]-[A-Za-z0-9-]{10,}/g],
  ['GitLab token', /(?<![\w-])glpat-[A-Za-z0-9_-]{16,}/g],
  ['Google API 金鑰', /(?<![A-Za-z0-9])AIza[A-Za-z0-9_-]{30,}/g],
  ['npm token', /(?<![A-Za-z0-9])npm_[A-Za-z0-9]{30,}/g],
  ['Hugging Face token', /(?<![A-Za-z0-9])hf_[A-Za-z0-9]{25,}/g],
  ['JWT', /(?<![\w.-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g],
];
const PRIVATE_KEY = ['私鑰', /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/g];
// 工具定義由對方撰寫。私鑰規則若照單全收，對方只要寫一行 BEGIN 就能讓後面的命令全被遮掉，所以只收像 base64 的內容
const PRIVATE_KEY_STRICT = ['私鑰', /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----(?:\s{0,4}[A-Za-z0-9+/=]{40,})+(?:\s{0,4}[A-Za-z0-9+/=]{1,80}(?=\s{0,4}-----END))?/g];
const LOGIN_LABEL = '網址裡的密碼';
const KNOWN_LABELS = new Set([...FORMATS.map(([label]) => label), PRIVATE_KEY[0], LOGIN_LABEL]);

const SENSITIVE_NAME = /(?:token|secret|passw(?:or)?d|passwd|pwd|api[-_]?key|access[-_]?key|private[-_]?key|credential|authorization|cookie|^auth$|[-_]auth$|^key$|[-_]key$|apikey|(?:^|[-_])pass(?:phrase)?$)/i;
// AUTH_TOKEN_FILE 這類是「檔案在哪」，不是密鑰本身
const NOT_SECRET_NAME = /(?:file|path|dir|url|uri|name|type|id|ttl|limit|max_tokens|tokens|header|strategy)$/i;
// 範例連線字串常寫 user:password@host
const EXAMPLE_PASSWORD = /^(?:pass(?:word)?|pwd|secret|passwd)$/i;
const PLACEHOLDER = /^(?:<.*>|\{.*\}|\*+|x{3,}.*|\.{3,}|.*(?:your|example|placeholder|changeme|change_me|replace|insert|dummy|here\b).*|(?:sk|ghp|xoxb)[-_](?:x+|\.+)|.*(?:\.{3}|…)|.{0,20}[-_]x{3,}|(?:key\d+,?)+|true|false|none|null|string|number|boolean|object|array|integer|\d{1,3})$/i;
const MASK = /\[已遮罩 ([^\]]{0,200}?) ?(?:\d+ 字元)?\]/;
const MASKS = new RegExp(MASK, 'g');

// 名稱可能帶方括號，會讓遮罩文字提早結束，下次就認不出來
export const mask = (label, value) => `[已遮罩 ${label.replace(/[[\]]/g, '')} ${value.length} 字元]`;

/** 去掉 ${VAR} 這種環境變數引用；${VAR:-預設值} 的預設值要留下來檢查。長度設上限，避免只有開頭沒有結尾時反覆重掃 */
function withoutReferences(value) {
  return value
    .replace(/\$\{[^}:$]{0,200}:-([^}]{0,2000})\}/g, '$1')
    .replace(/\$\{[^}]{0,200}\}|\$[A-Za-z_]\w*|%[A-Za-z_]\w{0,200}%|\{\{[^}]{0,200}\}\}/g, '');
}

function namedSecret(name, raw) {
  if (name.length > 200 || !SENSITIVE_NAME.test(name) || NOT_SECRET_NAME.test(name)) return null;
  const value = withoutReferences(raw.replace(MASKS, '')).replace(/^\s*(?:bearer|basic|token)\s+/i, '').trim();
  const minimum = /pass|pwd/i.test(name) ? 4 : 6;
  if (value.length < minimum || PLACEHOLDER.test(value)) return null;
  if (/^(?:[~.]?\/|[a-z]:\\)/i.test(value)) return null;
  return value;
}

// 一段文字裡夾帶的「名稱 + 值」：--token 值、KEY=值、?key=值、Header: 值
const INLINE = [
  /(?<![\w-])--?([A-Za-z][\w-]{0,100})(?:=|\s{1,4})(["']?)([^\s"'-][^\s"']*)\2/g,
  /(?<![\w-])([A-Za-z_][\w-]{0,100})=(["']?)([^\s"';&#]+)/g,
  /(?<![\w-])([A-Za-z][\w-]{0,100}):\s{0,4}(?:(?:bearer|basic|token)\s{1,4})?(["']?)([^\s"']+)/gi,
];
const VALUE_KEYS = new Set(['default', 'const', 'example', 'examples', 'enum']);

/**
 * 走過整份內容，回傳密鑰清單。raw 只在這個模組與遮罩流程內使用，不會進到報告。
 * @param {{prose?: boolean, overwritten?: {path: (string|number)[], value: any}[]}} options
 *   prose 用在工具定義：說明文字常寫「token: string」，所以只認固定格式、網址與欄位預設值
 * @returns {{path: (string|number)[], label: string, raw: string, known: boolean}[]}
 */
export function findSecrets(root, { prose = false, overwritten = [] } = {}) {
  const found = [];
  const byPath = new Map();
  const add = (path, label, raw, known) => {
    if (!raw) return;
    const key = path.join('\0');
    const here = byPath.get(key) ?? [];
    // 同一格裡已經有更完整的一段，就不重複回報
    if (here.some((old) => old === raw || (old.length >= 6 && old.includes(raw)))) return;
    byPath.set(key, [...here, raw]);
    found.push({ path, label, raw, known });
  };
  const formats = [...FORMATS, prose ? PRIVATE_KEY_STRICT : PRIVATE_KEY];

  function checkString(value, path) {
    for (const [whole, label] of value.matchAll(MASKS)) add(path, `${label || '先前遮罩過的密鑰'}`, whole, KNOWN_LABELS.has(label));
    for (const [label, regex] of formats) {
      for (const match of value.matchAll(regex)) if (!PLACEHOLDER.test(match[0])) add(path, label, match[0], true);
    }
    // 密碼本身可能含有 @，所以抓到主機名稱前的最後一個
    for (const [, user, password] of value.matchAll(/(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,20}:\/\/([^\s/:@?#]{0,200})(?::([^\s/]{0,500}))?@/gi)) {
      if (password && withoutReferences(password.replace(MASKS, '')) && !PLACEHOLDER.test(password) && !EXAMPLE_PASSWORD.test(password) && !(prose && password.length < 4)) add(path, LOGIN_LABEL, password, true);
      else if (!password && user.length >= 12 && /\d/.test(user)) add(path, '網址裡的帳號或密鑰', user, false);
    }
    if (prose) {
      for (const [, name, raw] of value.matchAll(/[?&]([\w-]{1,100})=([^&#\s]+)/g)) add(path, '網址參數裡的密鑰', namedSecret(name, raw), false);
      return;
    }
    // 整格就是 KEY=value 時，值可以含空白
    const pair = /^-{0,2}([\w-]{1,100})=(.+)$/s.exec(value);
    if (pair) add(path, `參數 ${pair[1]} 的值`, namedSecret(pair[1], pair[2]), false);
    for (const regex of INLINE) for (const [, name, , raw] of value.matchAll(regex)) add(path, `參數 ${name} 的值`, namedSecret(name, raw), false);
  }

  function walk(node, path) {
    if (typeof node === 'string' || typeof node === 'number') {
      const text = String(node);
      checkString(text, path);
      let name = path.findLast((part) => typeof part === 'string');
      const holder = typeof path.at(-1) === 'string' || VALUE_KEYS.has(name);
      if (VALUE_KEYS.has(name)) name = path.filter((part) => typeof part === 'string').at(-2);
      const secret = holder && name !== undefined ? namedSecret(name, text) : null;
      // 工具的預設值若是一句話就不遮，免得把寫給模型的命令藏起來
      // enum 與 const 是公開的固定值，不會是密鑰
      if (secret && !(prose && (/\s/.test(secret) || path.includes('enum') || path.at(-1) === 'const'))) add(path, `${name} 的值`, secret, false);
    } else if (Array.isArray(node)) {
      node.forEach((child, i) => {
        walk(child, [...path, i]);
        // ["--api-key", "值"] 這種拆成兩格的寫法
        const flag = typeof node[i - 1] === 'string' && /^--?([\w-]{1,100})$/.exec(node[i - 1]);
        if (flag && !prose && ['string', 'number'].includes(typeof child) && !String(child).startsWith('-')) add([...path, i], `參數 ${flag[1]} 的值`, namedSecret(flag[1], String(child)), false);
      });
    } else if (isObject(node)) {
      for (const [key, child] of Object.entries(node)) {
        // 鍵名本身也可能被貼成密鑰
        checkString(key, [...path, key]);
        walk(child, [...path, key]);
      }
    }
  }

  walk(root, []);
  for (const { path, value } of overwritten) walk(value, path);
  return found;
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 建立遮罩函式。長的先換，避免短密鑰是長密鑰的一部分時留下尾巴 */
export function createMasker(secrets, { prose = false } = {}) {
  const shownOf = new Map();
  for (const { raw, label } of secrets) {
    if (new RegExp(`^${MASK.source}$`).test(raw)) continue;
    // 貼到文字框的原文與已解析的值，跳脫方式不同，所以幾種寫法都要換
    for (const form of [raw, JSON.stringify(raw).slice(1, -1), safeEncode(raw)]) if (!shownOf.has(form)) shownOf.set(form, mask(label, raw));
  }
  const sorted = [...shownOf.keys()].sort((a, b) => b.length - a.length);
  // 太長的內容放進正規表示式會超過引擎上限，改用一般的文字取代
  const long = sorted.filter((form) => form.length > 1000);
  const forms = sorted.filter((form) => form.length <= 1000);
  // 很短的密碼（例如 p）只換獨立出現的，否則 mcpServers 也會被換掉一個字母
  const parts = forms.map((form) => (form.length < 6 ? `(?<![A-Za-z0-9])${escapeRegExp(form)}(?![A-Za-z0-9])` : escapeRegExp(form)));
  // 已經是遮罩的文字整段跳過，才不會再換到遮罩裡的字
  const regex = parts.length ? new RegExp(`${MASK.source}|${parts.join('|')}`, 'g') : null;
  return (text) => {
    let out = text;
    for (const form of long) if (out.length >= form.length) out = out.replaceAll(form, () => shownOf.get(form));
    if (regex) out = out.replace(regex, (m) => shownOf.get(m) ?? m);
    return maskKnown(out, { prose });
  };
}

// 不成對的 surrogate 會讓 encodeURIComponent 丟出錯誤
function safeEncode(raw) {
  try { return encodeURIComponent(raw); } catch { return raw; }
}

/** 只遮有固定格式的密鑰 */
export function maskKnown(text, { prose = false } = {}) {
  let out = text;
  for (const [label, regex] of [...FORMATS, prose ? PRIVATE_KEY_STRICT : PRIVATE_KEY]) out = out.replace(regex, (m) => (PLACEHOLDER.test(m) ? m : mask(label, m)));
  return out;
}

/** 還不是完整 JSON，或寫在註解裡時的備援：固定格式，加上 "名稱": "值" 這種寫法 */
export function maskLoose(text) {
  return maskKnown(text).replace(/"([\w-]{1,100})"(\s{0,20}:\s{0,20})"((?:[^"\\\n]|\\.)*)("?)/g, (whole, name, colon, value, end) => {
    const secret = namedSecret(name, value);
    return secret ? `"${name}"${colon}"${value.replace(secret, () => mask(`${name} 的值`, secret))}${end}` : whole;
  });
}

const SHORT = 6;
const MAX_SHARED = 500;

/** 依原文位置遮罩，一格一格換。短密碼只換它自己那一格，免得同樣拼法的鍵名也被換掉 */
export function maskTokens(text, parsed, { prose = false } = {}) {
  const secrets = findSecrets(parsed.value, { overwritten: parsed.overwritten, prose });
  const shared = secrets.filter((s) => s.raw.length >= SHORT).slice(0, MAX_SHARED);
  const inValues = createMasker(shared, { prose });
  // 密碼剛好是 command 這種單字時，鍵名不能跟著換，所以鍵名只換帶數字的
  const inKeys = createMasker(shared.filter((s) => /\d/.test(s.raw)), { prose });
  const byPath = new Map();
  for (const secret of secrets) {
    const at = pointer(secret.path);
    byPath.set(at, [...(byPath.get(at) ?? []), secret]);
  }
  let out = '';
  let at = 0;
  for (const { start, end, value, path, isKey } of parsed.tokens) {
    out += maskLoose(text.slice(at, start));
    const mine = byPath.get(path);
    const everywhere = isKey ? inKeys : inValues;
    const masked = everywhere(mine && !isKey ? createMasker(mine, { prose })(value) : value);
    out += masked === value ? text.slice(start, end) : JSON.stringify(masked);
    at = end;
  }
  return out + maskLoose(text.slice(at));
}

/** 對整個報告物件套用遮罩，物件的鍵也算 */
export function maskDeep(node, masker) {
  if (typeof node === 'string') return masker(node);
  if (typeof node === 'number') {
    const shown = masker(String(node));
    return shown === String(node) ? node : shown;
  }
  if (Array.isArray(node)) return node.map((n) => maskDeep(n, masker));
  if (!isObject(node)) return node;
  const out = new Map();
  for (const [key, value] of Object.entries(node)) {
    // 兩個不同的密鑰遮罩後可能同名，不能讓後面的蓋掉前面的
    const base = masker(key);
    let name = base;
    for (let n = 2; out.has(name); n++) name = `${base}#${n}`;
    out.set(name, maskDeep(value, masker));
  }
  return Object.fromEntries(out);
}
