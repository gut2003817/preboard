// 把套件裡的 JS/TS 解析成語法樹，並記下每個名稱在哪裡宣告。
// 只解析文字，不 import、不執行。

import { parse } from '../vendor/acorn/acorn.mjs';
import { isObject } from '../core/json.js';

const CODE = /\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/i;
const NOT_PRODUCT = /(?:^|\/)(?:node_modules|tests?|__tests__|__mocks__|fixtures|coverage|e2e)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/i;
const SOURCE_LIMIT = 30_000_000;
const FILE_LIMIT = 10_000_000;

/** 從 package.json 的執行檔與入口開始，沿著 import 找到實際用得到的檔案，再補上其餘的 */
export function loadModules(files, manifest) {
  const modules = new Map();
  const stats = { parsed: 0, failed: [], typescript: [], tooLarge: [], bundledDependencies: 0 };
  let used = 0;
  const load = (path, reachable) => {
    if (modules.has(path) || stats.failed.includes(path) || stats.typescript.includes(path) || stats.tooLarge.includes(path)) return null;
    const code = files.get(path);
    if (code.length > FILE_LIMIT || used + code.length > SOURCE_LIMIT) { stats.tooLarge.push(path); return null; }
    used += code.length;
    if (TYPESCRIPT.test(path) && !stripTypes) { stats.typescript.push(path); return null; }
    const ast = parseCode(code, path);
    if (!ast) { stats.failed.push(path); return null; }
    stats.parsed++;
    const module = analyze(ast, path, code);
    module.reachable = reachable;
    modules.set(path, module);
    return module;
  };

  const queue = entryPoints(files, manifest);
  while (queue.length) {
    const module = load(queue.shift(), true);
    for (const source of module?.sources ?? []) {
      const target = resolveFile(files, module.path, source);
      if (target && CODE.test(target)) queue.push(target);
      // 有些套件把相依套件一起包進來，工具可能定義在那裡
      else if (!source.startsWith('.')) queue.push(...bundledEntry(files, source));
    }
  }
  for (const path of files.keys()) {
    if (/(?:^|\/)node_modules\//.test(path)) { stats.bundledDependencies++; continue; }
    if (CODE.test(path) && !NOT_PRODUCT.test(path)) load(path, false);
  }
  return { modules, stats };
}

function entryPoints(files, manifest) {
  const wanted = [];
  const collect = (node) => {
    if (typeof node === 'string') wanted.push(node);
    else if (isObject(node)) Object.values(node).forEach(collect);
  };
  for (const key of ['bin', 'main', 'module', 'exports']) collect(manifest[key]);
  if (!wanted.length) wanted.push('index.js');
  return [...new Set(wanted.map((p) => resolveFile(files, '', p.startsWith('.') ? p : `./${p}`)).filter((p) => p && CODE.test(p) && !/\.d\.[cm]?ts$/.test(p)))];
}

function bundledEntry(files, source) {
  const name = source.split('/').slice(0, source.startsWith('@') ? 2 : 1).join('/');
  const root = `node_modules/${name}/`;
  if (!files.has(`${root}package.json`)) return [];
  let manifest;
  try { manifest = JSON.parse(files.get(`${root}package.json`)); } catch { return []; }
  const inner = new Map([...files].filter(([p]) => p.startsWith(root)).map(([p, v]) => [p.slice(root.length), v]));
  return entryPoints(inner, { main: manifest.main, exports: manifest.exports, module: manifest.module }).map((p) => root + p);
}

export function resolveFile(files, from, source) {
  if (!source.startsWith('.')) return null;
  const base = joinPath(from, source);
  const swapped = base.replace(/\.([cm]?)js$/, '.$1ts');
  return [base, `${base}.js`, `${base}.mjs`, `${base}.cjs`, `${base}.ts`, swapped, `${base}.json`, `${base}/index.js`, `${base}/index.ts`, `${base}/index.mjs`].find((p) => files.has(p)) ?? null;
}

// 套件裡的路徑一律用 /，和作業系統無關
function joinPath(from, source) {
  const out = [];
  for (const part of [...from.split('/').slice(0, -1), ...source.split('/')]) {
    if (!part || part === '.') continue;
    if (part === '..' && out.length && out.at(-1) !== '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

const TYPESCRIPT = /\.[cm]?tsx?$/i;
// Node 內建的型別移除，不需要另外裝 TypeScript。瀏覽器沒有這個功能，遇到時要說看不到
const stripTypes = globalThis.process?.getBuiltinModule?.('node:module')?.stripTypeScriptTypes;

function parseCode(code, path) {
  let source = code;
  if (TYPESCRIPT.test(path)) {
    try { source = stripTypes(code, { mode: 'transform' }); } catch { return null; }
  }
  for (const sourceType of ['module', 'script']) {
    try {
      return parse(source, { ecmaVersion: 'latest', sourceType, allowHashBang: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, allowImportExportEverywhere: true, allowSuperOutsideMethod: true });
    } catch { /* 換另一種模式再試，兩種都不行才算失敗 */ }
  }
  return null;
}

const FUNCTION = /^(?:FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/;
const CANDIDATE = /^(?:CallExpression|ObjectExpression|ClassBody)$/;

/** 走一遍語法樹。用自己的堆疊而不用遞迴，免得很深的程式讓檢查當掉 */
function analyze(ast, path, code) {
  const root = { vars: new Map(), parent: null, isFunction: true };
  const module = { path, code, scope: root, sources: new Set(), exports: new Map(), stars: [], nodes: [], calls: new Map() };
  const assignments = [];
  const stack = [[ast, root]];

  while (stack.length) {
    let [node, scope] = stack.pop();
    if (FUNCTION.test(node.type)) {
      if (node.type === 'FunctionDeclaration' && node.id) { node.calledAs = node.id.name; declare(scope, node.id.name); }
      scope = { vars: new Map(), parent: scope, isFunction: true, fn: node };
      node.params.forEach((p, i) => bindParam(p, i, scope));
    } else if (/^(?:BlockStatement|ForStatement|ForOfStatement|ForInStatement|CatchClause|SwitchStatement)$/.test(node.type)) {
      scope = { vars: new Map(), parent: scope, isFunction: false };
    }

    if (node.type === 'VariableDeclaration') {
      const home = node.kind === 'var' ? functionScope(scope) : scope;
      for (const d of node.declarations) bindPattern(d.id, d.init, home, scope);
    } else if (node.type === 'AssignmentExpression' && node.operator === '=') {
      if (node.left.type === 'Identifier') assignments.push([node.left.name, node.right, scope]);
      else commonExport(node, module, scope);
    } else if (/^(?:Import|Export)/.test(node.type)) moduleSyntax(node, module, scope);

    if (node.type === 'CallExpression' && node.callee.type === 'Identifier') {
      if (!module.calls.has(node.callee.name)) module.calls.set(node.callee.name, []);
      module.calls.get(node.callee.name).push([node, scope]);
    }
    const required = requireSource(node);
    if (required) module.sources.add(required);
    if (CANDIDATE.test(node.type) || node.type === 'MemberExpression' || node.type === 'NewExpression' || node.type === 'ImportExpression' || node.type === 'AssignmentPattern') module.nodes.push([node, scope]);

    for (const key in node) {
      const child = node[key];
      if (Array.isArray(child)) { for (const c of child) if (c?.type) stack.push([c, scope]); } else if (child?.type) stack.push([child, scope]);
    }
  }
  // 有些打包工具會先宣告、之後才給值
  for (const [name, right, scope] of assignments) {
    const binding = lookup(scope, name);
    if (binding) binding.inits.push({ node: right, scope });
  }
  module.nodes.sort((a, b) => a[0].start - b[0].start);
  for (const list of module.calls.values()) list.sort((a, b) => a[0].start - b[0].start);
  return module;
}

const functionScope = (scope) => { let s = scope; while (!s.isFunction) s = s.parent; return s; };

export function lookup(scope, name) {
  for (let s = scope; s; s = s.parent) if (s.vars.has(name)) return s.vars.get(name);
  return null;
}

function declare(scope, name, extra = {}) {
  const old = scope.vars.get(name);
  if (old) return old;
  const binding = { inits: [], ...extra };
  scope.vars.set(name, binding);
  return binding;
}

// 記住參數是第幾個。之後遇到「自己包一層的註冊函式」時，才能把呼叫處的值代進來
function bindParam(p, index, scope) {
  const target = p.type === 'AssignmentPattern' ? p.left : p;
  if (target.type === 'Identifier') declare(scope, target.name).param = { index };
  else if (target.type === 'ObjectPattern') {
    for (const q of target.properties) {
      const local = q.type === 'Property' && (q.value.type === 'AssignmentPattern' ? q.value.left : q.value);
      if (local?.type === 'Identifier' && !q.computed) declare(scope, local.name).param = { index, key: q.key.name ?? q.key.value };
    }
  }
}

const functionIn = (init) => (FUNCTION.test(init?.type) ? init : FUNCTION.test(init?.arguments?.[0]?.type) ? init.arguments[0] : null);

function bindPattern(pattern, init, home, scope) {
  if (pattern?.type === 'Identifier') {
    const fn = functionIn(init);
    if (fn) fn.calledAs = pattern.name;
    const binding = declare(home, pattern.name);
    if (init) binding.inits.push({ node: init, scope });
  } else if (pattern?.type === 'ObjectPattern') {
    for (const p of pattern.properties) {
      const target = p.type === 'Property' && (p.value.type === 'AssignmentPattern' ? p.value.left : p.value);
      if (target?.type !== 'Identifier') continue;
      const binding = declare(home, target.name);
      const key = p.key.name ?? p.key.value;
      if (init && !p.computed) binding.inits.push({ node: init, scope, key });
    }
  } else if (pattern?.type === 'AssignmentPattern') bindPattern(pattern.left, null, home, scope);
}

function moduleSyntax(node, module, scope) {
  const source = node.source?.value;
  if (typeof source === 'string') module.sources.add(source);
  if (node.type === 'ImportDeclaration') {
    for (const s of node.specifiers) {
      const name = s.type === 'ImportDefaultSpecifier' ? 'default' : s.type === 'ImportNamespaceSpecifier' ? '*' : s.imported.name ?? s.imported.value;
      declare(module.scope, s.local.name, { from: { source, name } });
    }
  } else if (node.type === 'ExportAllDeclaration') module.stars.push(source);
  else if (node.type === 'ExportDefaultDeclaration') module.exports.set('default', { node: node.declaration, scope });
  else if (node.type === 'ExportNamedDeclaration') {
    for (const s of node.specifiers) {
      const local = s.local.name ?? s.local.value;
      module.exports.set(s.exported.name ?? s.exported.value, source ? { from: { source, name: local } } : { node: { type: 'Identifier', name: local }, scope });
    }
    for (const d of node.declaration?.declarations ?? []) if (d.id.type === 'Identifier') module.exports.set(d.id.name, { node: d.id, scope });
  }
}

// exports.x = 與 module.exports = { x }
function commonExport(node, module, scope) {
  const { left, right } = node;
  if (left.type !== 'MemberExpression' || left.computed) return;
  const owner = left.object;
  const isExports = (n) => n.type === 'Identifier' && n.name === 'exports';
  const isModuleExports = (n) => n.type === 'MemberExpression' && n.object.name === 'module' && n.property.name === 'exports';
  if (isExports(owner) || isModuleExports(owner)) {
    // TypeScript 會先寫 exports.x = void 0，那不是真正的值
    if (right.type !== 'UnaryExpression' && right.type !== 'AssignmentExpression') module.exports.set(left.property.name, { node: right, scope });
  } else if (isModuleExports(left)) {
    module.exports.set('default', { node: right, scope });
    if (right.type === 'ObjectExpression') for (const p of right.properties) if (p.type === 'Property' && !p.computed) module.exports.set(p.key.name ?? p.key.value, { node: p.value, scope });
  }
}

/** require('x') 或 import('x') 的 x；__importStar(require('x')) 這種包裝也認得 */
export function requireSource(node) {
  if (node?.type === 'AwaitExpression') return requireSource(node.argument);
  if (node?.type === 'ImportExpression') return typeof node.source.value === 'string' ? node.source.value : '';
  if (node?.type !== 'CallExpression') return '';
  // esbuild 會把 require 改名成 __require
  if (/^(?:__)?require\d*$/.test(node.callee.name ?? '') && typeof node.arguments[0]?.value === 'string') return node.arguments[0].value;
  if (/^__(?:import(?:Star|Default)|toESM)$/.test(node.callee.name ?? node.callee.property?.name ?? '')) return requireSource(node.arguments[0]);
  return '';
}
