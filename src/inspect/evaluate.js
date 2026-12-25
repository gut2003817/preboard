// 不執行程式，只把「看得出來的常數」算出來：字串、樣板、相加、陣列、物件，
// 以及 zod 這類用函式描述參數的寫法。算不出來就回傳 UNKNOWN，不猜。

import { isObject } from '../core/json.js';
import { lookup, requireSource, resolveFile } from './modules.js';

export const UNKNOWN = Symbol('unknown');
/** 樣板字串裡執行時才知道的部分，用這個記號代替 */
export const HOLE = '{?}';
const MAX_DEPTH = 60;
const MAX_SIZE = 400_000;
const MAX_STEPS = 3_000_000;

const SCHEMA_ROOT = new Set(['string', 'number', 'boolean', 'integer', 'object', 'strictobject', 'looseobject', 'array', 'enum', 'nativeenum', 'union', 'discriminatedunion', 'literal', 'record', 'any', 'unknown', 'date', 'tuple', 'null', 'int', 'bigint', 'url', 'email', 'uuid', 'preprocess', 'lazy', 'intersection']);

/** params：把某個函式的參數當成已知的值來算，用在自己包一層的註冊函式 */
export function createEvaluator(files, modules, params = new Map()) {
  const cache = new WeakMap();
  const sizes = new WeakMap();
  let steps = 0;

  // 別人的程式可以寫出指數成長的字串或物件，所以每個結果都記大小，超過就放棄
  const sizeOf = (v) => (typeof v === 'string' ? v.length : isObject(v) || Array.isArray(v) ? sizes.get(v) ?? 0 : 1);
  const keep = (value, size) => {
    if (size > MAX_SIZE) return UNKNOWN;
    if (typeof value === 'object' && value !== null) sizes.set(value, size);
    return value;
  };

  function evaluate(node, scope, module, depth = 0) {
    if (!node || depth > MAX_DEPTH || ++steps > MAX_STEPS) return UNKNOWN;
    if (cache.has(node)) return cache.get(node);
    cache.set(node, UNKNOWN); // 互相引用時停在這裡
    const value = compute(node, scope, module, depth + 1);
    cache.set(node, value);
    return value;
  }

  function compute(node, scope, module, depth) {
    const go = (n) => evaluate(n, scope, module, depth);
    switch (node.type) {
      case 'Literal': return node.regex || typeof node.value === 'bigint' ? UNKNOWN : node.value;
      case 'TemplateLiteral': return template(node, go);
      case 'TaggedTemplateExpression': return template(node.quasi, go);
      case 'BinaryExpression': {
        if (node.operator !== '+') return UNKNOWN;
        const [a, b] = [go(node.left), go(node.right)];
        // 有一邊算不出來時留下記號，另一邊的文字仍然要檢查
        if (typeof a !== 'string' && typeof b !== 'string') return UNKNOWN;
        const show = (v) => (v === UNKNOWN || typeof v === 'object' ? HOLE : String(v));
        return keep(show(a) + show(b), sizeOf(a) + sizeOf(b));
      }
      case 'UnaryExpression': {
        const v = go(node.argument);
        if (node.operator === '!' && v !== UNKNOWN) return !v; // 壓縮過的程式把 true 寫成 !0
        return node.operator === '-' && typeof v === 'number' ? -v : UNKNOWN;
      }
      case 'LogicalExpression': { const left = go(node.left); return left === UNKNOWN || left === null || left === '' ? go(node.right) : left; }
      case 'ConditionalExpression': { const a = go(node.consequent); return a === UNKNOWN ? go(node.alternate) : a; }
      case 'SequenceExpression': return go(node.expressions.at(-1));
      case 'AwaitExpression': return go(node.argument);
      case 'ArrayExpression': return array(node, go);
      case 'ObjectExpression': return object(node, go);
      case 'Identifier': return identifier(node.name, scope, module, depth);
      case 'MemberExpression': return member(node, scope, module, depth, go);
      case 'CallExpression': return call(node, go);
      default: return UNKNOWN;
    }
  }

  function template(node, go) {
    let out = '';
    for (let i = 0; i < node.quasis.length; i++) {
      out += node.quasis[i].value.cooked ?? node.quasis[i].value.raw;
      if (i < node.expressions.length) {
        const v = go(node.expressions[i]);
        out += ['string', 'number', 'boolean'].includes(typeof v) ? String(v) : HOLE;
      }
      if (out.length > MAX_SIZE) return UNKNOWN;
    }
    return out;
  }

  function array(node, go) {
    const out = [];
    let size = 1;
    for (const e of node.elements) {
      if (!e) continue;
      const v = go(e.type === 'SpreadElement' ? e.argument : e);
      if (v === UNKNOWN) continue;
      size += sizeOf(v) + 1;
      if (e.type === 'SpreadElement') { if (Array.isArray(v)) out.push(...v); } else out.push(v);
      if (size > MAX_SIZE) return UNKNOWN;
    }
    return keep(out, size);
  }

  function object(node, go) {
    const out = {};
    let size = 1;
    const put = (key, value) => Object.defineProperty(out, key, { value, enumerable: true, configurable: true, writable: true });
    for (const p of node.properties) {
      if (p.type === 'SpreadElement') {
        const v = go(p.argument);
        if (isObject(v)) { size += sizeOf(v); for (const [k, x] of Object.entries(v)) put(k, x); }
        continue;
      }
      if (p.kind !== 'init' || p.method) continue;
      const key = p.computed ? go(p.key) : p.key.name ?? p.key.value;
      const v = go(p.value);
      if (v === UNKNOWN || typeof key === 'symbol' || typeof key === 'object') continue;
      size += sizeOf(v) + String(key).length;
      put(String(key), v);
      if (size > MAX_SIZE) return UNKNOWN;
    }
    return keep(out, size);
  }

  function identifier(name, scope, module, depth) {
    if (name === 'undefined') return UNKNOWN;
    const binding = lookup(scope, name);
    if (!binding) return UNKNOWN;
    if (params.has(binding)) return params.get(binding);
    if (binding.from) return exported(module, binding.from.source, binding.from.name, depth);
    // 給過兩次以上的值，就看不出用的是哪一個
    if (binding.inits.length !== 1) return UNKNOWN;
    const { node, scope: home, key } = binding.inits[0];
    if (key === undefined) return evaluate(node, home, module, depth);
    const source = requireSource(node);
    if (source) return exported(module, source, key, depth);
    const whole = evaluate(node, home, module, depth);
    return pick(whole, key);
  }

  const pick = (value, key) => ((isObject(value) || Array.isArray(value)) && Object.hasOwn(value, key) ? value[key] : UNKNOWN);

  function member(node, scope, module, depth, go) {
    const key = node.computed ? go(node.property) : node.property.name;
    if (typeof key !== 'string' && typeof key !== 'number') return UNKNOWN;
    if (node.object.type === 'Identifier') {
      const binding = lookup(scope, node.object.name);
      if (binding?.from?.name === '*') return exported(module, binding.from.source, key, depth);
      const source = binding?.inits.length === 1 && binding.inits[0].key === undefined && requireSource(binding.inits[0].node);
      if (source) return exported(module, source, key, depth);
    }
    const owner = go(node.object);
    // zod 的 schema.shape 就是它的欄位
    if (key === 'shape' && isObject(owner?.properties)) return owner;
    return pick(owner, key);
  }

  function exported(module, source, name, depth) {
    const path = resolveFile(files, module.path, source);
    if (!path || depth > MAX_DEPTH) return UNKNOWN;
    if (path.endsWith('.json')) {
      try { const v = JSON.parse(files.get(path)); return name === 'default' ? keep(v, files.get(path).length) : pick(v, name); } catch { return UNKNOWN; }
    }
    const target = modules.get(path);
    if (!target) return UNKNOWN;
    const found = target.exports.get(name);
    if (found?.from) return exported(target, found.from.source, found.from.name, depth + 1);
    if (found) return evaluate(found.node, found.scope, target, depth + 1);
    for (const star of target.stars) {
      const v = exported(target, star, name, depth + 1);
      if (v !== UNKNOWN) return v;
    }
    return UNKNOWN;
  }

  function call(node, go) {
    const { callee } = node;
    if (callee.type === 'MemberExpression' && !callee.computed) {
      const method = callee.property.name;
      if (['trim', 'trimEnd', 'trimStart', 'toString', 'freeze'].includes(method)) return go(method === 'freeze' ? node.arguments[0] : callee.object);
      if (method === 'join') {
        const [list, by] = [go(callee.object), node.arguments[0] ? go(node.arguments[0]) : ','];
        if (!Array.isArray(list) || typeof by !== 'string') return UNKNOWN;
        return keep(list.map((v) => (typeof v === 'object' ? HOLE : String(v))).join(by), sizeOf(list) + by.length * list.length);
      }
      if (method === 'concat') {
        const parts = [callee.object, ...node.arguments].map(go);
        if (Array.isArray(parts[0])) return keep(parts.filter((p) => p !== UNKNOWN).flat(), parts.reduce((n, p) => n + sizeOf(p), 0));
        if (typeof parts[0] === 'string') return keep(parts.map((p) => (typeof p === 'string' ? p : HOLE)).join(''), parts.reduce((n, p) => n + sizeOf(p), 0));
      }
    }
    const name = (callee.type === 'SequenceExpression' ? callee.expressions.at(-1) : callee);
    const called = name.name ?? name.property?.name ?? '';
    const schema = schemaCall(node, go);
    if (schema !== UNKNOWN) return schema;
    // zodToJsonSchema(X)、lazySchema(X)、dedent(文字) 這類只是換個包裝，看裡面那個
    return /schema|^(?:de|out)dent$|text$/i.test(called) && node.arguments.length ? go(node.arguments[0]) : UNKNOWN;
  }

  // z.string().min(1).describe('說明')：從外往內走，收集說明，最裡面那一層是型別
  function schemaCall(node, go) {
    let description;
    let extra = null;
    for (let n = node; n?.type === 'CallExpression' && n.callee.type === 'MemberExpression' && !n.callee.computed; n = n.callee.object) {
      const method = n.callee.property.name;
      const arg = n.arguments[0];
      if (method === 'describe' && description === undefined) { const d = go(arg); if (typeof d === 'string') description = d; continue; }
      if (method === 'meta' && description === undefined) { const d = go(arg)?.description; if (typeof d === 'string') description = d; continue; }
      if ((method === 'extend' || method === 'merge') && !extra) { const more = go(arg); extra = more?.properties ?? (isObject(more) ? more : null); continue; }
      const inner = n.callee.object;
      // string().optional().describe('說明')：走到最裡面那個沒有前綴的函式
      if (inner.type === 'CallExpression' && inner.callee.type === 'Identifier') {
        const known = go(inner);
        return isObject(known) ? finish({ ...known }, description, extra) : description === undefined ? UNKNOWN : finish({}, description, extra);
      }
      const base = inner.type === 'Identifier' || inner.type === 'MemberExpression' ? inner : null;
      if (!base) continue;
      if (SCHEMA_ROOT.has(method.toLowerCase())) return finish(schemaOf(method.toLowerCase(), n.arguments, go), description, extra);
      // const Base = z.object(...)；Base.extend(...) 或 Base.describe(...)
      const known = go(base);
      return isObject(known) && (known.type || known.properties) ? finish({ ...known }, description, extra) : description === undefined ? UNKNOWN : finish({}, description, extra);
    }
    if (description !== undefined) return finish({}, description, extra);
    // 打包後的 zod 會變成一般函式：object({ … })、string$1()
    const bare = (node.callee.type === 'Identifier' ? node.callee.name : '').replace(/\$?\d*$/, '').replace(/^_/, '');
    return /^(?:strictObject|looseObject|object|string|number|boolean|array|enum|union|literal|record)$/.test(bare) ? finish(schemaOf(bare.toLowerCase(), node.arguments, go), undefined, null) : UNKNOWN;
  }

  function finish(schema, description, extra) {
    if (extra) schema.properties = { ...schema.properties, ...extra };
    if (description !== undefined) schema.description = description;
    let size = 1;
    for (const v of Object.values(schema)) size += sizeOf(v);
    if (isObject(schema.properties)) for (const [k, v] of Object.entries(schema.properties)) size += k.length + sizeOf(v);
    return keep(schema, size);
  }

  function schemaOf(type, args, go) {
    const first = args[0] ? go(args[0]) : UNKNOWN;
    const options = args.map(go).findLast((v) => isObject(v) && typeof v.description === 'string');
    const out = {};
    if (type.endsWith('object')) { out.type = 'object'; if (isObject(first)) out.properties = first; }
    else if (type === 'array') { out.type = 'array'; if (isObject(first)) out.items = first; }
    else if (type === 'enum') { if (Array.isArray(first)) out.enum = first; }
    else if (type === 'literal') { if (first !== UNKNOWN) out.const = first; }
    else if (type.includes('union')) { const list = args.map(go).find(Array.isArray); if (list) out.anyOf = list; }
    else if (['string', 'number', 'boolean', 'integer'].includes(type)) out.type = type;
    // TypeBox 把說明放在最後一個參數，zod 的 object 第一個參數則是欄位
    if (options && options !== out.properties && typeof options.description === 'string') out.description = options.description;
    return out;
  }

  return { evaluate, get exhausted() { return steps > MAX_STEPS; } };
}
