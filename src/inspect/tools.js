// 從語法樹找出工具定義。常見寫法：
//   server.tool('名稱', '描述', 參數, 處理函式)
//   server.registerTool('名稱', { description, inputSchema, annotations }, 處理函式)
//   server.addTool({ name, description, parameters, execute })
//   tools: [{ name, description, inputSchema }]
//   class X { name = '…'; description = '…'; schema = … }
// 執行時才組出來的工具看不到，會在結果裡說明。

import { isObject } from '../core/json.js';
import { createEvaluator, HOLE, UNKNOWN } from './evaluate.js';
import { lookup, resolveFile } from './modules.js';

const NAME = /^[\w.:/-]{1,128}$/;
const SCHEMA_KEYS = ['inputSchema', 'input_schema', 'parameters', 'schema', 'paramsSchema', 'zodSchema', 'jsonSchema', 'input', 'inputs'];
const HANDLER_KEYS = ['handler', 'execute', 'callback', 'invoke'];
// 命令列子指令、prompt、resource 也有 name 與 description，靠這些鍵分辨
const NOT_TOOL_KEYS = ['args', 'arguments', 'argsSchema', 'subcommands', 'usage', 'aliases', 'uri', 'uriTemplate', 'options', 'version'];
const MAX_CALL_SITES = 600;
const HINT = /Hint$/;

export function extractTools(files, modules) {
  const { evaluate } = createEvaluator(files, modules);
  const found = [];
  let unresolved = 0;

  for (const module of modules.values()) {
    const add = (how, node, tool) => {
      if (typeof tool.name !== 'string' || !NAME.test(tool.name) || tool.name === tool.description) return false;
      found.push({ tool: clean(tool), file: module.path, line: lineOf(module, node), how, reachable: module.reachable, partial: JSON.stringify(tool).includes(HOLE) });
      return true;
    };
    for (const [node, scope] of module.nodes) {
      const go = (n) => (n ? evaluate(n, scope, module) : UNKNOWN);
      if (node.type === 'CallExpression') {
        const result = fromCall(node, go);
        if (result && !add(result.how, node, result.tool) && !throughWrapper(node, scope, module, (n, g) => fromCall(n, g)?.tool)) unresolved++;
      } else if (node.type === 'ObjectExpression') {
        fromObject(node, go, (tool, how) => add(how, node, tool) || throughWrapper(node, scope, module, (n, g) => { let t; fromObject(n, g, (x) => { t = x; }); return t; }));
      }
      else if (node.type === 'ClassBody') { const tool = fromClass(node, go); if (tool) add('class', node, tool); }
    }
  }
  // function tool(name, description, …) { server.registerTool(name, { description … }) }
  // 名稱是參數，要到呼叫這個函式的地方才知道
  function throughWrapper(node, scope, module, read) {
    let s = scope;
    while (s && !(s.fn?.calledAs && [...s.vars.values()].some((b) => b.param))) s = s.parent;
    if (!s) return false;
    let any = false;
    for (const [caller, callNode, callScope] of callers(s.fn.calledAs, s.parent, module)) {
      const params = new Map();
      for (const binding of s.vars.values()) {
        if (!binding.param) continue;
        const value = callNode.arguments[binding.param.index] ? evaluate(callNode.arguments[binding.param.index], callScope, caller) : UNKNOWN;
        params.set(binding, binding.param.key === undefined ? value : isObject(value) && Object.hasOwn(value, binding.param.key) ? value[binding.param.key] : UNKNOWN);
      }
      const inner = createEvaluator(files, modules, params);
      const tool = read(node, (n) => (n ? inner.evaluate(n, scope, module) : UNKNOWN));
      if (typeof tool?.name === 'string' && NAME.test(tool.name) && !tool.name.includes('{')) {
        any = true;
        found.push({ tool: clean(tool), file: caller.path, line: lineOf(caller, callNode), how: 'wrapper', reachable: caller.reachable, partial: JSON.stringify(tool).includes(HOLE) });
      }
    }
    return any;
  }

  function* callers(name, home, module) {
    const own = lookup(home, name);
    let n = 0;
    for (const m of modules.values()) {
      for (const [node, scope] of m.calls.get(name) ?? []) {
        const binding = lookup(scope, name);
        const imported = binding?.from && resolveFile(files, m.path, binding.from.source) === module.path;
        if (((m === module && binding === own) || imported) && ++n <= MAX_CALL_SITES) yield [m, node, scope];
      }
    }
  }

  for (const [path, text] of files) fromJson(path, text, (tool) => found.push({ tool: clean(tool), file: path, line: 1, how: 'json', reachable: false, partial: false }));
  return { ...choose(found), unresolved };
}

function lineOf(module, node) {
  // TypeScript 移除型別後位置會有出入，只當參考
  let line = 1;
  for (let i = module.code.indexOf('\n'); i >= 0 && i < node.start; i = module.code.indexOf('\n', i + 1)) line++;
  return line;
}

function fromCall(node, go) {
  const callee = node.callee.type === 'SequenceExpression' ? node.callee.expressions.at(-1) : node.callee;
  const name = callee.type === 'MemberExpression' ? (callee.computed ? '' : callee.property.name) : callee.name ?? '';
  let args = node.arguments;
  if (callee.type === 'MemberExpression' && (name === 'tool' || name === 'registerTool')) {
    if (args.length < 2) return null;
  } else if (/^(?:register|add|define|create)\w*Tool$/.test(name)) {
    // registerAppTool(server, '名稱', …) 這種包裝，從第一個字串開始看
    const at = args.findIndex((a) => typeof go(a) === 'string');
    if (at < 0 || at > 1) return null; // 物件寫法由 fromObject 處理
    args = args.slice(at);
    if (args.length < 2) return null;
  } else {
    // register('名稱', { description, inputSchema }, 處理函式)：函式叫什麼都可能，看參數的樣子
    const config = args[1];
    const keys = config?.type === 'ObjectExpression' ? config.properties.map(keyOf) : [];
    if (args.length < 2 || typeof args[0].value !== 'string' || !keys.includes('description') || !(keys.includes('inputSchema') || keys.includes('annotations'))) return null;
    const value = go(config);
    return isObject(value) ? { how: 'registerTool()', tool: fromFields(value, { name: args[0].value }) } : null;
  }

  const first = go(args[0]);
  if (isObject(first)) return null;
  const tool = { name: first };
  for (const arg of args.slice(1)) {
    if (/Function/.test(arg.type)) break;
    const value = go(arg);
    if (typeof value === 'string' && tool.description === undefined) tool.description = value;
    else if (isObject(value)) readConfig(tool, value, name);
  }
  return { how: name === 'tool' ? 'tool()' : 'registerTool()', tool };
}

// 同一個位置可能是設定物件、參數定義或標註，看裡面的鍵決定
function readConfig(tool, value, method) {
  const keys = Object.keys(value);
  if (keys.length && keys.every((k) => HINT.test(k) || k === 'title')) { tool.annotations ??= value; return; }
  const isConfig = method !== 'tool' && (typeof value.description === 'string' || SCHEMA_KEYS.some((k) => k in value) || typeof value.title === 'string' || 'annotations' in value);
  if (!isConfig) { if (keys.length) tool.inputSchema ??= asSchema(value); return; }
  Object.assign(tool, fromFields(value, tool));
}

function fromFields(value, base = {}) {
  const tool = { ...base };
  for (const key of ['title', 'description']) if (typeof value[key] === 'string') tool[key] ??= value[key];
  const schema = SCHEMA_KEYS.map((k) => (Object.hasOwn(value, k) ? value[k] : null)).find(isObject);
  if (schema) tool.inputSchema ??= asSchema(schema);
  if (isObject(value.outputSchema)) tool.outputSchema ??= asSchema(value.outputSchema);
  if (isObject(value.annotations)) tool.annotations ??= value.annotations;
  return tool;
}

// { path: z.string() } 沒有外層的 object，補成一般的 JSON Schema
function asSchema(value) {
  if (typeof value.type === 'string' || isObject(value.properties) || value.$ref || value.anyOf) return value;
  return { type: 'object', properties: Object.fromEntries(Object.entries(value).filter(([, v]) => isObject(v))) };
}

const keyOf = (p) => (p.type !== 'SpreadElement' && !p.computed ? p.key.name ?? p.key.value : undefined);

function fromObject(node, go, add) {
  const keys = new Set(node.properties.map(keyOf));
  if (keys.has('name') && keys.has('description') && !NOT_TOOL_KEYS.some((k) => keys.has(k)) && [...SCHEMA_KEYS, ...HANDLER_KEYS, 'annotations'].some((k) => keys.has(k))) {
    const value = go(node);
    if (isObject(value) && value.description) add(fromFields(value, { name: value.name }), 'object');
  }
  // { my_tool: { description, inputSchema } }：名稱寫在鍵上
  for (const p of node.properties) {
    if (p.type === 'SpreadElement' || p.value?.type !== 'ObjectExpression') continue;
    const inner = new Set(p.value.properties.map(keyOf));
    if (inner.has('name') || !inner.has('description') || !['inputSchema', 'input_schema', 'parameters'].some((k) => inner.has(k))) continue;
    const value = go(p.value);
    if (isObject(value) && typeof value.description === 'string') add(fromFields(value, { name: String(p.computed ? go(p.key) : keyOf(p)) }), 'keyed');
  }
}

function fromClass(node, go) {
  const value = {};
  for (const m of node.body) {
    const key = m.key?.name;
    if (!['name', 'description', 'annotations', ...SCHEMA_KEYS].includes(key)) continue;
    let init = m.type === 'PropertyDefinition' ? m.value : null;
    // get name() { return '…' } 與 name() { return '…' }
    if (m.type === 'MethodDefinition' && m.kind !== 'set' && !m.value.params.length) init = m.value.body.body.find((s) => s.type === 'ReturnStatement')?.argument;
    const v = go(init);
    if (v !== UNKNOWN) value[key] = v;
  }
  return typeof value.name === 'string' && typeof value.description === 'string' ? fromFields(value, { name: value.name }) : null;
}

function fromJson(path, text, add) {
  if (!path.endsWith('.json') || /(?:^|\/)(?:package|tsconfig[\w.]*|package-lock)\.json$|node_modules\//.test(path) || !text.includes('"tools"')) return;
  let data;
  try { data = JSON.parse(text); } catch { return; }
  const list = [data?.tools, data?.result?.tools].find(Array.isArray) ?? [];
  for (const t of list) if (isObject(t) && typeof t.name === 'string' && NAME.test(t.name) && typeof t.description === 'string') add(fromFields(t, { name: t.name }));
}

function clean(tool) {
  const out = {};
  for (const key of ['name', 'title', 'description', 'inputSchema', 'outputSchema', 'annotations']) if (tool[key] !== undefined && tool[key] !== UNKNOWN) out[key] = tool[key];
  return out;
}

/** 套件常同時附上原始碼與編譯後的檔案，同名工具留最完整的一份。描述不同的另外保留，一樣要檢查 */
function choose(found) {
  const score = (f) => (f.reachable ? 1e6 : 0) + (f.tool.inputSchema ? 1e5 : 0) + (f.tool.annotations ? 1e4 : 0) + Math.min(9999, f.tool.description?.length ?? 0);
  const byName = new Map();
  for (const f of found) byName.set(f.tool.name, [...(byName.get(f.tool.name) ?? []), f]);
  const tools = [];
  const variants = [];
  for (const group of byName.values()) {
    group.sort((a, b) => score(b) - score(a));
    tools.push(group[0]);
    const seen = new Set([group[0].tool.description]);
    for (const f of group.slice(1)) if (f.tool.description && !seen.has(f.tool.description)) { seen.add(f.tool.description); variants.push(f); }
  }
  return { tools, variants };
}
