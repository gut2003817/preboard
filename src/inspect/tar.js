// 讀 npm 的 .tgz。內容只留在記憶體，從頭到尾不寫檔。
// 命令列和網頁共用這一份，所以只用兩邊都有的功能：Uint8Array、TextDecoder、DecompressionStream。
// 壓縮檔裡的路徑由對方決定。只要不落地，「../../」與符號連結就沒有東西可以覆寫。
// 但有這種路徑本身就不正常，所以仍要記下來告訴使用者。

import { InputError } from '../core/json.js';

export const LIMITS = {
  packed: 40_000_000,
  unpacked: 250_000_000,
  file: 12_000_000,
  text: 120_000_000,
  entries: 30_000,
};

const TEXT_FILE = /(?:\.(?:[cm]?js|[cm]?ts|jsx|tsx|json|md|markdown|gyp)|(?:^|\/)readme)$/i;
export const isTextFile = (path) => TEXT_FILE.test(path);

/** 路徑有沒有想跑到套件外面。回傳原因，正常時回傳空字串 */
export function unsafePath(path) {
  if (!path || path.includes('\0')) return '路徑是空的或含有空字元';
  if (/^(?:[/\\]|[a-z]:)/i.test(path)) return '絕對路徑';
  if (path.split(/[\\/]/).includes('..')) return '想跳到上層資料夾';
  return '';
}

/**
 * @param {Uint8Array} buffer
 * @returns {Promise<{files: Map<string, string>, entries: {path: string, size: number}[],
 *   unsafe: {path: string, reason: string}[], skipped: {path: string, reason: string}[]}>}
 */
export async function readTarball(buffer, limits = LIMITS) {
  if (buffer.length > limits.packed) throw new InputError(`套件壓縮檔超過 ${mb(limits.packed)} MB，沒有檢查`);
  let tar;
  try {
    const unpacked = new Blob([buffer]).stream().pipeThrough(new DecompressionStream('gzip'));
    // 邊展開邊算大小，壓縮炸彈會在途中就停下來
    tar = await collect(unpacked, limits.unpacked, `解開後超過 ${mb(limits.unpacked)} MB，沒有檢查`);
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError('這不是完整的 .tgz 檔');
  }

  const out = { files: new Map(), entries: [], unsafe: [], skipped: [] };
  let textBytes = 0;
  let count = 0;
  let next = {};
  for (let at = 0; at + 512 <= tar.length;) {
    const header = tar.subarray(at, at + 512);
    if (header.every((b) => b === 0)) break;
    if (!checksumOk(header)) throw new InputError('套件壓縮檔的內容壞掉了');
    if (++count > limits.entries) throw new InputError(`套件裡的檔案超過 ${limits.entries} 個，沒有檢查`);
    const type = String.fromCharCode(header[156] || 48);
    const size = next.size ?? number(header, 124, 12);
    const start = at + 512;
    if (!Number.isSafeInteger(size) || size < 0 || start + size > tar.length) throw new InputError('套件壓縮檔的檔案長度不合理');
    const body = tar.subarray(start, start + size);
    at = start + Math.ceil(size / 512) * 512;

    // 長路徑會寫在前一筆記錄裡
    if (type === 'x') { next = { ...next, ...pax(body) }; continue; }
    if (type === 'g') continue;
    if (type === 'L') { next.path = text(body); continue; }
    if (type === 'K') continue;
    const prefix = text(header.subarray(257, 262)) === 'ustar' ? text(header.subarray(345, 500)) : '';
    const raw = next.path ?? (prefix ? `${prefix}/` : '') + text(header.subarray(0, 100));
    next = {};
    if (type === '5') continue;

    const reason = unsafePath(raw);
    if (reason) { out.unsafe.push({ path: raw, reason }); continue; }
    if (type === '1' || type === '2') { out.unsafe.push({ path: raw, reason: type === '2' ? '符號連結' : '硬連結' }); continue; }
    if (type !== '0' && type !== '7') { out.unsafe.push({ path: raw, reason: '不是一般檔案' }); continue; }

    // npm 會拿掉第一層資料夾，通常叫 package
    const path = raw.replace(/^(?:\.\/)*[^/]+\//, '');
    out.entries.push({ path, size });
    if (!isTextFile(path)) continue;
    if (size > limits.file) { out.skipped.push({ path, reason: `超過 ${mb(limits.file)} MB` }); continue; }
    if (textBytes + size > limits.text) { out.skipped.push({ path, reason: '文字總量太大' }); continue; }
    textBytes += size;
    // 同名檔案以後面的為準，和 npm 安裝時的結果一致
    out.files.set(path, utf8(body));
  }
  if (!out.entries.length && !out.unsafe.length) throw new InputError('壓縮檔裡沒有檔案');
  return out;
}

const mb = (n) => Math.round(n / 1_000_000);
// 保留開頭的 BOM，和 Node 讀檔的結果一致
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
const utf8 = (bytes) => decoder.decode(bytes);
const text = (bytes) => { const end = bytes.indexOf(0); return utf8(end < 0 ? bytes : bytes.subarray(0, end)); };

/** 把串流收成一整塊，超過上限就停。不相信對方宣稱的大小 */
export async function collect(stream, limit, tooLarge) {
  const chunks = [];
  let size = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) { reader.cancel().catch(() => {}); throw new InputError(tooLarge); }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) { out.set(chunk, at); at += chunk.length; }
  return out;
}

function number(header, offset, length) {
  // 最高位元為 1 時是二進位寫法，用在很大的檔案。這種大小一定超過上限
  if (header[offset] & 0x80) return Number.MAX_SAFE_INTEGER;
  const value = text(header.subarray(offset, offset + length)).trim();
  return value === '' ? 0 : /^[0-7]+$/.test(value) ? parseInt(value, 8) : NaN;
}

function checksumOk(header) {
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : header[i];
  return sum === number(header, 148, 8);
}

function pax(body) {
  const out = {};
  for (let at = 0; at < body.length;) {
    const space = body.indexOf(32, at);
    const length = Number(utf8(body.subarray(at, Math.max(at, space))));
    if (space < 0 || !Number.isInteger(length) || length <= 0) break;
    const record = utf8(body.subarray(space + 1, at + length - 1));
    const equals = record.indexOf('=');
    const [key, value] = [record.slice(0, equals), record.slice(equals + 1)];
    if (key === 'path') out.path = value;
    if (key === 'size') out.size = Number(value);
    at += length;
  }
  return out;
}
