// 看程式用到哪些敏感能力。這裡只回答「程式碼裡有沒有出現」，
// 不代表一定會執行到，也不代表是壞事。真正做什麼要在隔離環境觀察。

import { lookup, requireSource } from './modules.js';

const MODULES = {
  exec: /^(?:child_process|execa|cross-spawn|shelljs|node-pty|zx|@homebridge\/node-pty[\w-]*)$/,
  files: /^(?:fs|fs\/promises|fs-extra|graceful-fs|glob|fast-glob|chokidar)$/,
  network: /^(?:https?|http2|net|tls|dgram|undici|axios|node-fetch|got|ws|ky|cross-fetch|superagent|socket\.io-client|eventsource)$/,
  dynamic: /^vm$/,
};
const WRITES = new Set(['writeFile', 'writeFileSync', 'appendFile', 'appendFileSync', 'createWriteStream', 'unlink', 'unlinkSync', 'rm', 'rmSync', 'rmdir', 'rmdirSync', 'rename', 'renameSync', 'copyFile', 'copyFileSync', 'mkdir', 'mkdirSync', 'chmod', 'chmodSync', 'symlink', 'outputFile', 'writeJson']);
const INSTALL_SCRIPTS = ['preinstall', 'install', 'postinstall'];

export const SIGNAL_LABEL = {
  install: '安裝時執行腳本', exec: '執行其他程式', files: '讀取檔案系統', write: '寫入或刪除檔案', network: '連線到網路', env: '讀環境變數', envAll: '讀整包環境變數', dynamic: '執行時才組出的程式碼',
};

/** @returns {{signals: Record<string, {count: number, first: string}>, env: string[], hosts: string[], install: {name: string, command: string}[]}} */
export function findSignals(files, modules, manifest) {
  const signals = {};
  const env = new Set();
  const hosts = new Map();

  for (const module of modules.values()) {
    const hit = (kind, node) => {
      const s = (signals[kind] ??= { count: 0, first: '', reachable: false });
      s.count++;
      if (!s.first || (module.reachable && !s.reachable)) s.first = `${module.path}:${line(module.code, node?.start ?? 0)}`;
      s.reachable ||= module.reachable;
    };
    for (const source of module.sources) {
      const bare = source.replace(/^node:/, '');
      for (const [kind, regex] of Object.entries(MODULES)) if (regex.test(bare)) hit(kind, { start: Math.max(0, module.code.indexOf(source)) });
    }
    const usesFiles = [...module.sources].some((s) => MODULES.files.test(s.replace(/^node:/, '')));
    for (const [node, scope] of module.nodes) {
      // function f(get = fetch)、request(url, fetch)：把 fetch 交給別人用，一樣是會連網
      const handed = node.type === 'AssignmentPattern' ? [node.right] : node.arguments ?? [];
      if (handed.some((a) => a.type === 'Identifier' && a.name === 'fetch' && !lookup(scope, 'fetch'))) hit('network', node);
      if (node.type === 'CallExpression' || node.type === 'NewExpression') {
        const { callee } = node;
        const global = callee.type === 'Identifier' && !lookup(scope, callee.name) ? callee.name : '';
        if (global === 'fetch' || global === 'WebSocket' || global === 'EventSource') hit('network', node);
        if (global === 'eval' || global === 'Function') hit('dynamic', node);
        const method = callee.type === 'MemberExpression' ? callee.property.name : callee.name;
        if (usesFiles && WRITES.has(method)) hit('write', node);
        // import(變數)、require(變數)：不知道會載入什麼
        if (global === 'require' && node.arguments[0] && !requireSource(node) && node.arguments[0].type !== 'Literal') hit('dynamic', node);
      } else if (isEnv(node)) {
        const name = node.computed ? node.property.value : node.property.name;
        if (typeof name === 'string') env.add(name);
        hit('env', node);
      }
    }
    wholeEnv(module, (node) => hit('envAll', node));
    for (const [, host] of module.code.matchAll(/["'`]https?:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)/gi)) hosts.set(host.toLowerCase(), (hosts.get(host.toLowerCase()) ?? 0) + 1);
  }

  const install = INSTALL_SCRIPTS.filter((k) => typeof manifest.scripts?.[k] === 'string').map((name) => ({ name, command: manifest.scripts[name] }));
  // 有 binding.gyp 又沒寫 install 時，npm 會自動編譯
  if (files.has('binding.gyp') && !manifest.scripts?.install && !manifest.scripts?.preinstall) install.push({ name: 'install', command: 'node-gyp rebuild（npm 自動加上）' });
  if (install.length) signals.install = { count: install.length, first: 'package.json', reachable: true };
  return { signals, env: [...env].sort(), hosts: [...hosts.keys()].filter((h) => !BORING_HOST.test(h)), install };
}

const BORING_HOST = /(?:^|\.)(?:json-schema\.org|w3\.org|example\.(?:com|org|net)|schema\.org|npmjs\.com|nodejs\.org|mozilla\.org|ietf\.org|spec\.openapis\.org)$/;
const isProcessEnv = (n) => n?.type === 'MemberExpression' && n.object.name === 'process' && n.property.name === 'env';
const isEnv = (node) => node.type === 'MemberExpression' && isProcessEnv(node.object);

// 把 process.env 整包交出去：{ ...process.env }、JSON.stringify(process.env)
function wholeEnv(module, hit) {
  for (const [node] of module.nodes) {
    if (node.type === 'ObjectExpression' && node.properties.some((p) => p.type === 'SpreadElement' && isProcessEnv(p.argument))) hit(node);
    else if (node.type === 'CallExpression' && node.arguments.some(isProcessEnv)) hit(node);
  }
}

function line(code, at) {
  let n = 1;
  for (let i = code.indexOf('\n'); i >= 0 && i < at; i = code.indexOf('\n', i + 1)) n++;
  return n;
}
