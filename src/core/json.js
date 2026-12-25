// 自己寫解析器而不用 JSON.parse，有三個原因：
// 1. SARIF 要行號，JSON.parse 不會告訴我們每個值在原文的哪裡。
// 2. VS Code 的設定檔允許註解與多餘逗號。
// 3. 重複的鍵會被 JSON.parse 悄悄蓋掉，人看到的和程式讀到的可能不是同一份。

const MAX_DEPTH = 100;

export class InputError extends Error {}

/**
 * 說明文件常只貼 "mcpServers": { … } 這一段，外面沒有大括號。補上之後就能檢查。
 * 只在同一行補，行號不會變。回傳補過的文字，不需要補時原樣回傳
 */
export const wrapFragment = (text) => (/^\s*"(?:mcpServers|servers)"\s*:/.test(text) ? `{${text}\n}` : text);

/** 把路徑片段組成 JSON Pointer（RFC 6901），例如 /mcpServers/files/args/1 */
export function pointer(parts) {
  return parts.map((p) => '/' + String(p).replace(/~/g, '~0').replace(/\//g, '~1')).join('');
}

/**
 * 解析 JSON（容許註解與結尾逗號）。
 * @returns {{value: any, positions: Map<string, number>, duplicates: string[],
 *   overwritten: {path: (string|number)[], value: any}[], tokens: {start: number, end: number, value: string, path: string, isKey?: boolean}[]}}
 */
export function parseJson(text) {
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const positions = new Map();
  const duplicates = [];
  // 被同名鍵蓋掉的值，程式讀不到但原文還在，裡面的密鑰一樣要處理
  const overwritten = [];
  // 每個字串與數字在原文的範圍，遮罩文字框時才能只換那一格
  const tokens = [];

  const fail = (message) => {
    throw new InputError(`JSON 第 ${lineAt(text, i)} 行：${message}`);
  };

  function skip() {
    for (;;) {
      while (i < text.length && ' \t\r\n'.includes(text[i])) i++;
      if (text.startsWith('//', i)) {
        const end = text.indexOf('\n', i);
        i = end < 0 ? text.length : end;
      } else if (text.startsWith('/*', i)) {
        const end = text.indexOf('*/', i + 2);
        if (end < 0) fail('註解沒有結尾');
        i = end + 2;
      } else return;
    }
  }

  function string() {
    const start = i++;
    while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    if (i >= text.length) fail('字串少了結尾的引號');
    i++;
    try {
      return JSON.parse(text.slice(start, i));
    } catch {
      i = start;
      return fail('字串裡有不合法的字元或跳脫');
    }
  }

  function value(path) {
    if (path.length > MAX_DEPTH) fail('巢狀太深');
    skip();
    const at = pointer(path);
    if (!positions.has(at)) positions.set(at, i);
    const c = text[i];
    if (c === '{') return object(path);
    if (c === '[') return array(path);
    if (c === '"') {
      const start = i;
      const text = string();
      tokens.push({ start, end: i, value: text, path: at });
      return text;
    }
    const literal = /^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(i, i + 400));
    if (!literal) fail(i >= text.length ? '內容不完整' : '這裡不是合法的 JSON');
    if (/\d/.test(literal[0])) tokens.push({ start: i, end: i + literal[0].length, value: literal[0], path: at });
    i += literal[0].length;
    return JSON.parse(literal[0]);
  }

  function object(path) {
    const out = {};
    const seen = new Set();
    i++;
    for (;;) {
      skip();
      if (text[i] === '}') { i++; return out; }
      if (text[i] !== '"') fail('這裡應該是用雙引號包住的名稱');
      const keyAt = i;
      const key = string();
      const here = [...path, key];
      tokens.push({ start: keyAt, end: i, value: key, path: pointer(here), isKey: true });
      if (seen.has(key)) {
        duplicates.push(pointer(here));
        overwritten.push({ path: here, value: out[key] });
      }
      seen.add(key);
      positions.set(pointer(here), keyAt);
      skip();
      if (text[i] !== ':') fail('名稱後面少了冒號');
      i++;
      // 用 defineProperty，避免名為 __proto__ 的鍵改到原型
      Object.defineProperty(out, key, { value: value(here), enumerable: true, configurable: true, writable: true });
      skip();
      if (text[i] === ',') i++;
      else if (text[i] !== '}') fail('少了逗號或右大括號');
    }
  }

  function array(path) {
    const out = [];
    i++;
    for (;;) {
      skip();
      if (text[i] === ']') { i++; return out; }
      out.push(value([...path, out.length]));
      skip();
      if (text[i] === ',') i++;
      else if (text[i] !== ']') fail('少了逗號或右中括號');
    }
  }

  const result = value([]);
  skip();
  if (i < text.length) fail('結尾有多出來的內容');
  return { value: result, positions, duplicates, overwritten, tokens };
}

export function lineAt(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) if (text[i] === '\n') line++;
  return line;
}

export const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
