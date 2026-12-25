// 把「套件名@版本、本機資料夾、.tgz」三種來源都讀成同一種形式：記憶體裡的檔案清單。

import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { InputError } from '../core/json.js';
import { getManifest, getTarball, parseSpec } from './registry.js';
import { isTextFile, LIMITS, readTarball } from './tar.js';

const SKIP_FOLDERS = new Set(['node_modules', '.git', 'coverage']);

export async function openSource(target, options = {}) {
  const stat = statSync(target, { throwIfNoEntry: false });
  if (stat?.isDirectory()) return { kind: 'folder', label: target, ...readFolder(target) };
  if (stat?.isFile()) {
    if (stat.size > LIMITS.packed) throw new InputError('壓縮檔太大，沒有檢查');
    return { kind: 'file', label: target, ...readTarball(readFileSync(target)) };
  }
  // 看起來是路徑卻不存在時，不要拿去問 npm
  if (/^(?:[./~\\]|[a-z]:[\\/])|\.t?gz$/i.test(target)) throw new InputError('找不到這個檔案或資料夾');
  const spec = parseSpec(target);
  const manifest = await getManifest(spec, options);
  const files = readTarball(await getTarball(manifest, options));
  return { kind: 'npm', label: `${manifest.name}@${manifest.version}`, integrity: manifest.dist.integrity ?? '', pinned: spec.exact, ...files };
}

/** 讀本機資料夾。不跟著符號連結走，免得被帶到套件外面 */
export function readFolder(root, limits = LIMITS) {
  const out = { files: new Map(), entries: [], unsafe: [], skipped: [] };
  let bytes = 0;
  const stack = [root];
  while (stack.length) {
    const folder = stack.pop();
    for (const name of readdirSync(folder)) {
      const full = join(folder, name);
      const path = relative(root, full).split(sep).join('/');
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) { out.skipped.push({ path, reason: '符號連結' }); continue; }
      if (stat.isDirectory()) { if (!SKIP_FOLDERS.has(name)) stack.push(full); continue; }
      if (!stat.isFile()) continue;
      if (out.entries.length >= limits.entries) throw new InputError(`檔案超過 ${limits.entries} 個，沒有檢查`);
      out.entries.push({ path, size: stat.size });
      if (!isTextFile(path)) continue;
      if (stat.size > limits.file || bytes + stat.size > limits.text) { out.skipped.push({ path, reason: '檔案太大' }); continue; }
      bytes += stat.size;
      out.files.set(path, readRegular(full));
    }
  }
  return out;
}

// 檢查完到打開之間檔案可能被換成連結，所以用 O_NOFOLLOW 打開並再確認一次
function readRegular(path) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!fstatSync(fd).isFile()) throw new InputError('檔案在檢查途中被換掉了');
    return readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
}
