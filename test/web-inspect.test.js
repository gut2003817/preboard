// 網頁版拆套件。用 dist 裡真正會上線的那段程式，放進沒有 Node 功能的環境執行，再和命令列的結果比對。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { inspect } from '../src/inspect/inspect.js';
import { npmPackages } from '../src/core/fix.js';
import { pack } from './helpers/tar.js';

const html = readFileSync(new URL('../dist/index.html', import.meta.url), 'utf8');
const core = /<script id="core">([\s\S]*?)<\/script>/.exec(html)[1];

function browser(fetch) {
  // 只給瀏覽器也有的東西。沒有 process、require、Buffer
  const context = vm.createContext({ fetch, crypto, btoa, Blob, DecompressionStream, TextDecoder, TextEncoder, Uint8Array, URL, AbortSignal, console });
  vm.runInContext(core, context);
  return async (name, input) => { context.input = input; return JSON.parse(JSON.stringify(await vm.runInContext(`runJob(${JSON.stringify(name)}, input)`, context))); };
}

function registry(files) {
  const data = pack(files);
  const { name, version } = files['package.json'];
  const manifest = { name, version, dist: { tarball: `https://registry.npmjs.org/${name}/-/x.tgz`, integrity: `sha512-${createHash('sha512').update(data).digest('base64')}` } };
  const asked = [];
  return { asked, data, fetcher: async (url, options) => { asked.push([url, Object.keys(options.headers)]); return new Response(url.endsWith('.tgz') ? data : JSON.stringify(manifest)); } };
}

const demo = Object.fromEntries(['index.js', 'lib/setup.js'].map((p) => [p, readFileSync(new URL(`../examples/demo-package/${p}`, import.meta.url), 'utf8')]));
demo['package.json'] = JSON.parse(readFileSync(new URL('../examples/demo-package/package.json', import.meta.url), 'utf8'));

test('同一個套件，網頁和命令列的登機證一樣', async () => {
  const npm = registry(demo);
  const { ok } = await browser(npm.fetcher)('inspect', { name: 'demo-trip-notes@1.2.0' });
  assert.deepEqual(ok, JSON.parse(JSON.stringify(await inspect('demo-trip-notes@1.2.0', { fetcher: registry(demo).fetcher }))));
  assert.deepEqual(ok.findings.map((f) => f.id), ['T01', 'T05', 'P01']);
  // 瀏覽器不能自己加 user-agent，否則會多一次預檢請求
  assert.deepEqual(npm.asked.flatMap(([, headers]) => headers), ['accept']);
});

test('網頁上選 .tgz，壞檔與找不到套件都有看得懂的說明', async () => {
  const run = browser(async () => new Response('', { status: 404 }));
  assert.equal((await run('inspectFile', { data: new Uint8Array(registry(demo).data), label: 'a.tgz' })).ok.tools.length, 3);
  assert.match((await run('inspectFile', { data: new Uint8Array([1, 2, 3]), label: 'a.tgz' })).error, /不是完整的 .tgz/);
  assert.match((await run('inspect', { name: 'missing' })).error, /找不到/);
  assert.match((await run('inspect', { name: '../x' })).error, /套件名稱看不懂/);
});

test('瀏覽器讀不了 TypeScript 時要說出來，不能默默漏掉', async () => {
  const files = { 'package.json': { name: 'ts', version: '1.0.0', main: 'index.js' }, 'index.js': `server.tool('a', 'Read.', {}, h);`, 'src/b.ts': `server.tool('b' as string, 'Read.', {}, h);` };
  const { ok } = await browser(registry(files).fetcher)('inspect', { name: 'ts@1.0.0' });
  assert.deepEqual(ok.tools.map((t) => t.name), ['a']);
  assert.match(ok.unseen[0].text, /1 個 TypeScript/);
  assert.deepEqual((await inspect('ts@1.0.0', { fetcher: registry(files).fetcher })).tools.map((t) => t.name).sort(), ['a', 'b']);
});

test('設定檔裡的 npm 套件，鎖了版本的也要列出來', () => {
  const server = (command, ...args) => ({ command, args });
  const mcpServers = { a: server('npx', '-y', '@x/a@1.2.3', '/tmp'), b: server('cmd', '/c', 'npx', 'b'), c: server('uvx', 'c'), d: server('npx', './local'), e: server('node', 'e.js'), f: { url: 'https://x.example' }, g: server('npx', 'github:x/y'), h: server('npx', 'b') };
  assert.deepEqual(npmPackages(JSON.stringify({ mcpServers })), ['@x/a@1.2.3', 'b']);
});
