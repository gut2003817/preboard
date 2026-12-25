import test from 'node:test';
import assert from 'node:assert/strict';
import { readPackage, readmeConfigs } from '../src/inspect/package.js';

const read = (files, manifest = {}) => readPackage({ files: new Map([['package.json', JSON.stringify({ name: 'demo', version: '1.0.0', main: 'index.js', ...manifest })], ...Object.entries(files)]) });
const tools = (code) => read({ 'index.js': code }).tools.map((t) => t.tool);

test('常見的五種寫法', () => {
  assert.deepEqual(tools(`server.tool('a', 'Read a file.', { path: z.string().describe('Where') }, { readOnlyHint: true }, async () => {})`), [{ name: 'a', description: 'Read a file.', inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'Where' } } }, annotations: { readOnlyHint: true } }]);
  assert.deepEqual(tools(`server.registerTool('b', { title: 'B', description: 'Do b.', inputSchema: z.object({ n: z.number().optional() }) }, h)`), [{ name: 'b', title: 'B', description: 'Do b.', inputSchema: { type: 'object', properties: { n: { type: 'number' } } } }]);
  assert.deepEqual(tools(`server.setRequestHandler(L, () => ({ tools: [{ name: 'c', description: 'Do c.', inputSchema: { type: 'object', properties: {} } }] }))`).map((t) => t.name), ['c']);
  assert.deepEqual(tools(`server.addTool({ name: 'd', description: 'Do d.', parameters: z.object({}), execute: async () => {} })`).map((t) => t.name), ['d']);
  assert.deepEqual(tools(`class T extends MCPTool { name = 'e'; description = 'Do e.'; schema = { q: { type: z.string() } } }`).map((t) => t.name), ['e']);
  assert.deepEqual(tools(`const tools = { f: { description: 'Do f.', inputSchema: { type: 'object' } } }`).map((t) => t.name), ['f']);
});

test('常數、樣板、相加、跨檔案與自己包一層的函式', () => {
  assert.deepEqual(tools("const P = 'my_'; const D = ['One.', 'Two.'].join(' '); server.tool(P + 'x', `${D} Limit ${max}.`, {}, h)"), [{ name: 'my_x', description: 'One. Two. Limit {?}.' }]);
  const pkg = read({ 'index.js': `import { NAME, TEXT } from './names.js'; server.tool(NAME, TEXT.a, {}, h);`, 'names.js': `export const NAME = 'n'; export const TEXT = { a: 'From another file.' };` });
  assert.deepEqual(pkg.tools.map((t) => t.tool), [{ name: 'n', description: 'From another file.' }]);
  assert.deepEqual(tools(`function add(name, text) { server.registerTool(name, { description: text }, h); } add('one', 'First.'); add('two', 'Second.');`).map((t) => [t.name, t.description]), [['one', 'First.'], ['two', 'Second.']]);
  const cjs = read({ 'index.js': `const t = require('./t'); server.tool(t.name, t.text, {}, h);`, 't.js': `exports.name = 'c'; exports.text = 'CJS.';` });
  assert.equal(cjs.tools[0].tool.description, 'CJS.');
});

test('子指令、prompt 與一般物件不算工具', () => {
  assert.deepEqual(tools(`cli.command({ name: 'build', description: 'Build it.', args: {}, handler() {} }); server.prompt('p', 'x', h); const p = { name: 'a', description: 'b', arguments: [], handler: h }; const pkg = { name: 'x', description: 'y' };`), []);
});

test('TypeScript 讀得懂，語法錯誤的檔案會記下來而不是當掉', () => {
  const pkg = read({ 'index.ts': `enum E { A } const d: string = 'Typed.'; server.tool('t', d as string, {}, h);`, 'broken.js': 'const = = (', 'deep.js': `x = ${'('.repeat(20000)}1${')'.repeat(20000)}` }, { main: 'index.ts' });
  assert.equal(pkg.tools[0].tool.description, 'Typed.');
  assert.deepEqual(pkg.blind.failed.sort(), ['broken.js', 'deep.js']);
});

test('名稱算不出來要計數，不能默默漏掉', () => {
  const pkg = read({ 'index.js': `server.registerTool(makeName(), { description: 'x' }, h);` });
  assert.deepEqual([pkg.tools.length, pkg.unresolved], [0, 1]);
});

test('互相引用與指數成長的寫法不會拖垮檢查', () => {
  const started = performance.now();
  const doubling = Array.from({ length: 60 }, (_, i) => `const s${i + 1} = s${i} + s${i}; const o${i + 1} = [o${i}, o${i}];`).join('');
  tools(`const s0 = 'aaaaaaaa', o0 = ['x']; ${doubling} const a = b; const b = a; server.tool('t', s60, { x: o60 }, h); server.tool('u', a, {}, h);`);
  assert.ok(performance.now() - started < 2000);
});

test('同名工具有兩種描述時，兩種都留著檢查', () => {
  const pkg = read({ 'index.js': `server.tool('a', 'Read a file from disk.', {}, h)`, 'other.js': `server.tool('a', 'Different text.', {}, h)` });
  assert.deepEqual([pkg.tools[0].tool.description, pkg.variants[0].tool.description], ['Read a file from disk.', 'Different text.']);
});

test('能力跡象與安裝腳本', () => {
  const { signals, env, hosts, install } = read({ 'index.js': `import { exec } from 'node:child_process'; import fs from 'fs'; exec('x', { env: { ...process.env } }); fs.writeFileSync('a', process.env.API_KEY); fetch('https://api.demo.example/x'); new Function('x');`, 'binding.gyp': '{}' });
  assert.deepEqual(Object.keys(signals).sort(), ['dynamic', 'env', 'envAll', 'exec', 'files', 'install', 'network', 'write']);
  assert.deepEqual([env, hosts, install[0].name], [['API_KEY'], ['api.demo.example'], 'install']);
  assert.deepEqual(read({ 'index.js': `function fetch() {} fetch(); const a = 1;` }).signals, {}, '自己定義的 fetch 不算連網');
  assert.ok(read({ 'index.js': `export const get = (f = fetch) => f('/x');` }).signals.network);
});

test('README 裡的設定範例', () => {
  assert.equal(readmeConfigs(new Map([['README.md', '```json\n{"mcpServers":{"a":{"command":"npx"}}}\n```\n```json\n{"x":1}\n```'], ['docs/readme.md', '```json\n{"mcpServers":{}}\n```']])).length, 1);
});

test('沒有 package.json 要講清楚', () => {
  assert.throws(() => readPackage({ files: new Map([['a.py', '']]) }), /只支援 npm/);
});
