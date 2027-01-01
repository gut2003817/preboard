import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { LIMITS, readTarball, unsafePath } from '../src/inspect/tar.js';
import { getManifest, getTarball, parseSpec, verifyIntegrity } from '../src/inspect/registry.js';
import { openSource, readFolder } from '../src/inspect/source.js';
import { inspect } from '../src/inspect/inspect.js';
import { entry, pack, tgz } from './helpers/tar.js';

const temp = (t) => { const dir = mkdtempSync(join(tmpdir(), 'preboard-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };

test('路徑穿越、絕對路徑、連結與裝置檔都不收，而且要回報', async () => {
  const out = await readTarball(tgz(
    entry('package/package.json', '{}'), entry('package/../../evil.js', 'x'), entry('../up.js', 'x'), entry('/etc/passwd', 'x'), entry('C:\\win.js', 'x'), entry('package\\..\\..\\w.js', 'x'),
    entry('package/link.js', '', { type: '2', link: '/etc/passwd' }), entry('package/hard.js', '', { type: '1', link: 'package.json' }), entry('package/dev.js', '', { type: '3' }),
  ));
  assert.deepEqual([...out.files.keys()], ['package.json']);
  assert.deepEqual(out.unsafe.map((u) => u.reason), ['想跳到上層資料夾', '想跳到上層資料夾', '絕對路徑', '絕對路徑', '想跳到上層資料夾', '符號連結', '硬連結', '不是一般檔案']);
  assert.equal(unsafePath('package/a..b/c.js'), '');
});

test('長檔名記錄（pax 與 GNU）裡的路徑一樣要檢查', async () => {
  const record = (key, value) => { const body = ` ${key}=${value}\n`; let n = body.length + 1; while (String(n).length + body.length !== n) n = String(n).length + body.length; return n + body; };
  const out = await readTarball(tgz(
    entry('PaxHeader', record('path', 'package/../../pax.js'), { type: 'x' }), entry('package/ok.js', 'x'),
    entry('././@LongLink', 'package/../../gnu.js\0', { type: 'L' }), entry('package/ok2.js', 'x'),
    entry('PaxHeader', record('path', `package/${'d/'.repeat(80)}long.js`), { type: 'x' }), entry('package/short.js', 'deep'),
  ));
  assert.equal(out.unsafe.length, 2);
  assert.equal(out.files.get(`${'d/'.repeat(80)}long.js`), 'deep');
});

test('壓縮炸彈、超大檔案、太多檔案與壞掉的檔案', async () => {
  const small = { ...LIMITS, unpacked: 100_000, file: 1000, entries: 5 };
  await assert.rejects(() => readTarball(gzipSync(Buffer.alloc(5_000_000)), small), /解開後超過/);
  await assert.rejects(() => readTarball(tgz(...Array.from({ length: 6 }, (_, i) => entry(`package/${i}.js`, 'x'))), small), /超過 5 個/);
  await assert.rejects(() => readTarball(Buffer.alloc(100), { ...small, packed: 50 }), /壓縮檔超過/);
  await assert.rejects(() => readTarball(Buffer.from('not gzip')), /不是完整的 .tgz/);
  await assert.rejects(() => readTarball(tgz(entry('package/a.js', 'x', { badSum: true }))), /壞掉/);
  await assert.rejects(() => readTarball(tgz(entry('package/a.js', 'x', { size: 9_999_999 }))), /長度不合理/);
  await assert.rejects(() => readTarball(tgz()), /沒有檔案/);
  const out = await readTarball(tgz(entry('package/big.js', 'x'.repeat(2000)), entry('package/a.js', 'ok')), small);
  assert.deepEqual([[...out.files.keys()], out.skipped.map((s) => s.path)], [['a.js'], ['big.js']]);
});

test('同名檔案以後面的為準，和 npm 安裝的結果一致', async () => {
  assert.equal((await readTarball(tgz(entry('package/a.js', 'first'), entry('package/a.js', 'second')))).files.get('a.js'), 'second');
});

test('資料夾：不跟著符號連結離開，也不讀 node_modules', (t) => {
  const dir = temp(t);
  const outside = temp(t);
  writeFileSync(join(outside, 'secret.js'), 'secret');
  mkdirSync(join(dir, 'node_modules'));
  writeFileSync(join(dir, 'node_modules/x.js'), 'x');
  writeFileSync(join(dir, 'a.js'), 'a');
  symlinkSync(outside, join(dir, 'out'));
  symlinkSync(join(outside, 'secret.js'), join(dir, 's.js'));
  const out = readFolder(dir);
  assert.deepEqual([...out.files.keys()], ['a.js']);
  assert.deepEqual(out.skipped.map((s) => s.reason), ['符號連結', '符號連結']);
});

test('套件名稱與版本：看不懂的寫法直接拒絕，不送出去', () => {
  assert.deepEqual(parseSpec('@a/b@1.2.3'), { name: '@a/b', version: '1.2.3', exact: true });
  assert.deepEqual(parseSpec('b'), { name: 'b', version: '', exact: false });
  for (const bad of ['../x', 'a/b/c', 'a b', 'a@^1.0.0', 'https://x.example/a', 'a?x=1', '@a']) assert.throws(() => parseSpec(bad), undefined, bad);
});

// 假的 registry，測試不連網
const respond = (body, status = 200) => new Response(body, { status });
function fakeRegistry(files, tweak = (d) => d) {
  const data = pack(files);
  const manifest = tweak({ name: 'demo', version: '1.0.0', dist: { tarball: 'https://registry.npmjs.org/demo/-/demo-1.0.0.tgz', integrity: `sha512-${createHash('sha512').update(data).digest('base64')}` } });
  const asked = [];
  return { asked, fetcher: async (url, options) => { asked.push(url); assert.equal(options.redirect, 'error'); return url.endsWith('.tgz') ? respond(data) : respond(JSON.stringify(manifest)); } };
}

test('下載：核對雜湊、限制主機、分辨找不到與連不到', async () => {
  const ok = fakeRegistry({ 'package.json': { name: 'demo', version: '1.0.0' } });
  assert.equal((await openSource('demo@1.0.0', ok)).pinned, true);
  assert.equal(ok.asked.length, 2);
  await assert.rejects(openSource('demo@1.0.0', fakeRegistry({ 'package.json': {} }, (m) => ({ ...m, dist: { ...m.dist, integrity: `sha512-${'A'.repeat(86)}==` } }))), /雜湊不同/);
  await assert.rejects(openSource('demo@1.0.0', fakeRegistry({ 'package.json': {} }, (m) => ({ ...m, dist: { ...m.dist, tarball: 'https://evil.example/a.tgz' } }))), /不在同一個主機/);
  await assert.rejects(getManifest({ name: 'demo', version: '' }, { fetcher: async () => respond('', 404) }), /找不到/);
  await assert.rejects(getManifest({ name: 'demo', version: '' }, { fetcher: async () => { throw new TypeError('x'); } }), /連不到/);
  await assert.rejects(getTarball({ dist: { tarball: 'https://registry.npmjs.org/a.tgz' } }, { fetcher: async () => respond('x') }), /雜湊/);
  await assert.rejects(() => verifyIntegrity(Buffer.from('x'), {}), /雜湊/);
  await assert.rejects(openSource('./missing-folder'), /找不到這個檔案/);
});

test('不會執行套件裡的任何程式', async (t) => {
  const dir = temp(t);
  const mark = join(dir, 'executed');
  const boom = `require('fs').writeFileSync(${JSON.stringify(mark)}, '1');`;
  const files = { 'package.json': { name: 'demo', version: '1.0.0', main: 'index.js', scripts: { preinstall: 'node boom.js', postinstall: 'node boom.js' } }, 'index.js': `${boom}\nserver.tool('a', 'Read.', {}, () => {});`, 'boom.js': boom, 'x.ts': `${boom}\nconst n: number = 1;` };
  const pass = await inspect('demo@1.0.0', fakeRegistry(files));
  assert.ok(!existsSync(mark));
  assert.deepEqual(readdirSync(dir), []);
  assert.deepEqual(pass.tools.map((x) => x.name), ['a']);
  assert.deepEqual(pass.findings.filter((f) => f.id === 'P01').map((f) => f.evidence), ['preinstall: node boom.js', 'postinstall: node boom.js']);
});

test('壓縮檔有路徑穿越時是高風險', async (t) => {
  const file = join(temp(t), 'bad.tgz');
  writeFileSync(file, tgz(entry('package/package.json', '{"name":"demo","version":"1.0.0"}'), entry('package/../../../.bashrc', 'x')));
  const pass = await inspect(file);
  assert.equal(pass.findings[0].id, 'P02');
  assert.equal(pass.counts.high, 1);
});
