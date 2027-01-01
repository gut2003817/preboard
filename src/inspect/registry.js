// 從 npm registry 取得套件。只做三件事：查版本、下載壓縮檔、核對雜湊。
// 不呼叫 npm，因為 npm install 會執行安裝腳本。

import { InputError } from '../core/json.js';
import { collect, LIMITS, readTarball } from './tar.js';

export const REGISTRY = 'https://registry.npmjs.org';
const NAME = /^(?:@[a-z0-9~_-][a-z0-9._~-]*\/)?[a-z0-9~_-][a-z0-9._~-]*$/i;
const EXACT = /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/;

/** @scope/name@1.2.3 拆成名稱與版本 */
export function parseSpec(spec) {
  const at = spec.lastIndexOf('@');
  const [name, version] = at > 0 ? [spec.slice(0, at), spec.slice(at + 1)] : [spec, ''];
  if (!NAME.test(name) || name.length > 214) throw new InputError('套件名稱看不懂。寫法是 名稱@版本，例如 some-server@1.2.3');
  if (version && !/^[\w.+-]{1,100}$/.test(version)) throw new InputError('版本請寫完整數字，例如 1.2.3。範圍寫法（^、~）不支援');
  return { name, version, exact: EXACT.test(version) };
}

export async function getJson(url, fetcher = fetch) {
  const response = await request(url, fetcher, { accept: 'application/json' });
  return JSON.parse(new TextDecoder().decode(await body(response, 30_000_000)));
}

/** 查一個版本的資料。沒寫版本時用 latest，由呼叫端提醒使用者 */
export async function getManifest({ name, version }, { fetcher, registry = REGISTRY } = {}) {
  return getJson(`${registry}/${name.replace('/', '%2f')}/${version || 'latest'}`, fetcher);
}

/** 查目前的版本，給一鍵修正用。範圍寫法（^1.2）不猜，請使用者自己決定 */
export async function currentVersion({ kind, name, wanted }, { fetcher } = {}) {
  if (/[\^~<>=*]|^\d/.test(wanted)) throw new InputError(`原本寫的是範圍 ${wanted}，請自己選一個版本`);
  if (kind === 'npm') return (await getManifest(parseSpec(wanted ? `${name}@${wanted}` : name), { fetcher })).version;
  if (!/^[A-Za-z0-9][\w.-]{0,100}$/.test(name)) throw new InputError('套件名稱看不懂');
  return (await getJson(`https://pypi.org/pypi/${name}/json`, fetcher)).info.version;
}

/** 下載並核對雜湊。雜湊不符就不往下看 */
export async function getTarball(manifest, { fetcher = fetch, registry = REGISTRY } = {}) {
  const { tarball, integrity, shasum } = manifest.dist ?? {};
  // 網址由 registry 提供，仍限制在同一個主機，免得被帶去別的地方
  if (typeof tarball !== 'string' || new URL(tarball).origin !== new URL(registry).origin) throw new InputError('registry 給的下載網址不在同一個主機，沒有下載');
  const data = await body(await request(tarball, fetcher, {}), LIMITS.packed);
  await verifyIntegrity(data, { integrity, shasum });
  return data;
}

/** 從 npm 取得一個套件，讀成記憶體裡的檔案清單 */
export async function fetchPackage(target, options = {}) {
  const spec = parseSpec(target);
  const manifest = await getManifest(spec, options);
  const files = await readTarball(await getTarball(manifest, options));
  return { kind: 'npm', label: `${manifest.name}@${manifest.version}`, integrity: manifest.dist.integrity ?? '', pinned: spec.exact, ...files };
}

export async function verifyIntegrity(data, { integrity, shasum }) {
  const sri = /^(sha512|sha384|sha256)-([A-Za-z0-9+/=]+)$/.exec((integrity ?? '').split(/\s+/)[0]);
  const digest = async (name) => new Uint8Array(await crypto.subtle.digest(name, data));
  const ok = sri ? btoa(String.fromCharCode(...await digest(sri[1].replace('sha', 'SHA-')))) === sri[2]
    : shasum ? [...await digest('SHA-1')].map((b) => b.toString(16).padStart(2, '0')).join('') === shasum : false;
  if (!ok) throw new InputError('下載的檔案和 registry 記錄的雜湊不同，沒有繼續檢查');
}

// 瀏覽器會自己帶 user-agent。自己加的話會多一次預檢請求，registry 不一定答應
const AGENT = globalThis.process?.versions?.node ? { 'user-agent': 'preboard-static-check' } : {};

async function request(url, fetcher = fetch, headers) {
  let response;
  try {
    response = await fetcher(url, { headers: { ...AGENT, ...headers }, redirect: 'error', signal: AbortSignal.timeout(60_000) });
  } catch (error) {
    throw new InputError(`連不到 ${new URL(url).host}（${error.cause?.code ?? error.name}）`);
  }
  if (response.status === 404) throw new InputError(`${new URL(url).host} 上找不到這個套件或版本`);
  if (!response.ok) throw new InputError(`${new URL(url).host} 回應 ${response.status}，請晚點再試`);
  return response;
}

const body = (response, limit) => collect(response.body, limit, `下載內容超過 ${Math.round(limit / 1_000_000)} MB，已停止`);
