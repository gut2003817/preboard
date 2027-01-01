// 網頁要做的工作清單。Web Worker 與主執行緒跑同一份，擋掉 Worker 時才有退路。

import { InputError } from './json.js';
import { scan } from './scan.js';
import { fixConfig, maskFixed, npmPackages, unpinnedPackages } from './fix.js';
import { makePass } from '../inspect/pass.js';
import { currentVersion, fetchPackage } from '../inspect/registry.js';
import { readTarball } from '../inspect/tar.js';

const JOBS = {
  scan,
  fix: ({ text, ...options }) => {
    const result = fixConfig(text, options);
    return { ...result, text: maskFixed(result.text), packages: unpinnedPackages(text), npm: npmPackages(text) };
  },
  // 這兩項會連網，只送出套件名稱與版本
  inspect: async ({ name }) => makePass(await fetchPackage(name)),
  latest: currentVersion,
  inspectFile: async ({ data, label }) => makePass({ kind: 'file', label, ...await readTarball(data) }),
  inspectExample: ({ files }) => makePass({ kind: 'example', label: '虛構的範例', files: new Map(Object.entries(files)), entries: Object.entries(files).map(([path, text]) => ({ path, size: text.length })) }),
};

/** 錯誤也用一般物件傳回。Worker 會弄丟錯誤的類別，畫面就分不出是輸入問題還是程式問題 */
export async function runJob(name, input) {
  try { return { ok: await JOBS[name](input) }; } catch (error) {
    return { error: error instanceof InputError ? error.message : '', stack: error instanceof InputError ? '' : String(error?.stack ?? error).slice(0, 500) };
  }
}
