// 設定檔規則。只看文字，不會啟動指令，也不會連到任何網址。

import { InputError, isObject, pointer } from './json.js';
import { finding } from './catalog.js';
import { findHidden, findMixedWords } from './text.js';

/** 不同客戶端把伺服器清單放在不同位置，這裡統一成同一種形式 */
export function readServers(config) {
  if (!isObject(config)) throw new InputError('設定檔最外層要是物件，例如 { "mcpServers": { ... } }');
  // 同一份檔案可能同時有好幾處清單，全部都要看，只看第一處會漏掉其他伺服器
  const bases = [['mcpServers'], ['servers'], ['mcp', 'servers']];
  // Claude Code 的 ~/.claude.json 會把各專案的伺服器放在 projects 底下
  if (isObject(config.projects)) for (const project of Object.keys(config.projects)) bases.push(['projects', project, 'mcpServers']);
  const found = [];
  let hasList = false;
  for (const base of bases) {
    const map = base.reduce((node, key) => (isObject(node) && Object.hasOwn(node, key) ? node[key] : undefined), config);
    if (map === undefined) continue;
    if (!isObject(map)) throw new InputError(`${base.at(-1)} 應該是物件，格式是 { "名稱": { ... } }`);
    hasList = true;
    for (const server of entries(map, base)) {
      const original = server.name;
      for (let n = 2; found.some((s) => s.name === server.name); n++) server.name = `${original}#${n}`;
      found.push(server);
    }
  }
  if (hasList) return found;
  // 教學文章常常只貼中間那一段，沒有外層的 mcpServers
  const values = Object.values(config);
  if (values.length && values.every((v) => isObject(v) && ('command' in v || 'url' in v))) return entries(config, []);
  if ('command' in config || 'url' in config) return [{ name: '未命名', entry: config, path: [] }];
  throw new InputError('找不到 mcpServers。請貼上包含伺服器設定的那一段');
}

function entries(map, base) {
  return Object.entries(map).map(([name, entry]) => {
    if (!isObject(entry)) throw new InputError(`伺服器「${name.slice(0, 40)}」的設定應該是物件`);
    checkShape(name, entry);
    return { name, entry, path: [...base, name] };
  });
}

// 看不懂的寫法要明講。默默略過會讓人以為檢查過而且沒問題
function checkShape(name, entry) {
  const who = `伺服器「${name.slice(0, 40)}」的`;
  for (const key of ['command', 'url', 'serverUrl', 'httpUrl']) {
    if (entry[key] !== undefined && typeof entry[key] !== 'string') throw new InputError(`${who} ${key} 應該是文字`);
  }
  if (entry.args !== undefined && !(Array.isArray(entry.args) && entry.args.every((a) => ['string', 'number', 'boolean'].includes(typeof a)))) throw new InputError(`${who} args 應該是文字的陣列`);
  for (const key of ['env', 'headers']) if (entry[key] !== undefined && !isObject(entry[key])) throw new InputError(`${who} ${key} 應該是物件`);
}

const str = (v) => (typeof v === 'string' ? v : '');
const basename = (command) => command.split(/[\\/]/).pop().toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, '');

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'fish', 'cmd', 'powershell', 'pwsh']);
const SHELL_RUN_FLAG = /^(?:-[a-z]*c|\/c|\/k|-command|-encodedcommand|-enc|-e)$/i;
const DOWNLOAD_AND_RUN = [
  /\b(?:curl|wget)\b[^|;]{0,500}\|\s*(?:sudo\s+)?(?:env\s+)?(?:ba|z|da)?sh\b/i,
  /\b(?:curl|wget)\b[^|;]{0,500}\|\s*(?:sudo\s+)?(?:python3?|node|deno|perl|ruby)\b/i,
  /\b(?:ba|z)?sh\s+(?:-c\s+)?["']?(?:<|\$)\(\s*(?:curl|wget)\b/i,
  /^\s*\$\(\s*(?:curl|wget)\b/i,
  /\b(?:curl|wget)\b.{0,300}(?:&&|;)\s*(?:chmod\s|(?:ba|z)?sh\s|\.\/)/i,
  /\b(?:iwr|irm|invoke-webrequest|invoke-restmethod|downloadstring)\b.{0,300}\b(?:iex|invoke-expression)\b/i,
  /\b(?:iex|invoke-expression)\b.{0,300}\b(?:iwr|irm|invoke-webrequest|invoke-restmethod|downloadstring)\b/i,
];

export function checkConfig(servers, secrets, duplicates = []) {
  const out = [];
  for (const { name, entry, path } of servers) {
    const add = (id, sub, extra) => out.push(finding(id, { source: 'config', path: pointer([...path, ...sub]), server: name, ...extra }));
    const args = Array.isArray(entry.args) ? entry.args.map(String) : [];
    const command = str(entry.command);

    checkName(name, add);
    checkLaunch(command, args, add);
    checkArgs(args, add);
    checkUrls(entry, args, add);
    checkEnv(entry.env, add);
    checkApproval(entry, add);
  }
  for (const { path, label, known } of secrets) {
    const server = servers.find((s) => s.path.every((part, i) => part === path[i]))?.name;
    out.push(finding('C04', { source: 'config', path: pointer(path), server, severity: known ? 'high' : 'medium', evidence: label, note: known ? '' : '依欄位名稱判斷，如果不是密鑰可以略過。' }));
  }
  for (const path of duplicates) out.push(finding('C12', { source: 'config', path, evidence: path }));
  return out;
}

function checkName(name, add) {
  if (findHidden(name).length) add('T02', [], { evidence: name, note: '出現在伺服器名稱。' });
  if (findMixedWords(name, 2).length) add('T04', [], { severity: 'high', evidence: name, note: '伺服器名稱混用了長得像英文字母的其他文字。' });
}

function checkLaunch(command, args, add) {
  if (!command) return;
  const tokens = splitCommand(command, args);
  const whole = [command, ...args].join(' ');

  if (/^(?:\/tmp|\/var\/tmp|\/dev\/shm)\/|[\\/](?:downloads|temp)[\\/]/i.test(command)) add('C11', ['command'], { evidence: command });
  if (DOWNLOAD_AND_RUN.some((r) => r.test(whole)) || args.some((a) => DOWNLOAD_AND_RUN.some((r) => r.test(a)))) {
    add('C03', args.length ? ['args'] : ['command'], { evidence: whole });
    return;
  }

  let rest = tokens;
  if (SHELLS.has(basename(tokens[0]))) {
    const flag = tokens.findIndex((t, i) => i > 0 && SHELL_RUN_FLAG.test(t));
    if (flag > 0) {
      const script = tokens.slice(flag + 1);
      // Windows 上常見 cmd /c npx ...，只是為了找到 npx.cmd，沒有串接其他指令，所以不算問題
      const plainWrapper = /^cmd$/.test(basename(tokens[0])) && !/[|&;<>`$]/.test(script.join(' '));
      if (!plainWrapper) add('C02', ['args'], { evidence: whole });
      rest = script.join(' ').trim().split(/\s+/);
    }
  }
  const pkg = findPackage(rest);
  if (pkg) add('C01', args.length ? ['args'] : ['command'], { evidence: pkg.name, severity: pkg.severity, note: pkg.note });
}

// 有人會把整行指令都塞在 command 裡
export const splitCommand = (command, args) => (args.length || !/\s/.test(command) || /^(?:[a-z]:)?[\\/]/i.test(command) ? [command, ...args] : command.trim().split(/\s+/));

const RUNNERS = {
  npx: 'npm', bunx: 'npm', uvx: 'python',
};
const RUNNER_PAIRS = { 'npm exec': 'npm', 'npm x': 'npm', 'pnpm dlx': 'npm', 'yarn dlx': 'npm', 'bun x': 'npm', 'pipx run': 'python', 'uv tool': 'python' };
const FLAGS_WITH_VALUE = new Set(['--registry', '--python', '-p', '--with', '--index-url', '--extra-index-url', '--index', '--cache-dir', '-w', '--workspace']);

/** 從啟動指令找出會即時下載的套件；已鎖定版本或本機路徑回傳 null。kind 只有能自動補版本的才有 */
export function findPackage(tokens) {
  const first = basename(tokens[0] ?? '');
  if (first === 'docker' || first === 'podman') return findImage(tokens);
  const { name, kind } = runnerPackage(tokens) ?? {};
  if (!name) return null;
  if (/^(?:git\+|https?:|github:)/i.test(name)) return /[@#][0-9a-f]{40}\b/i.test(name) ? null : { name, note: '直接從網址安裝，而且沒有指定 commit。' };
  const pinned = kind === 'npm' ? /.@v?\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(name) : /(?:===?|@)\d+(?:\.\d+)+[\w.+-]{0,60}$/.test(name);
  return pinned ? null : { name, kind };
}

/** npx、uvx 這類指令要執行哪個套件，不管有沒有鎖版本。本機路徑回傳 null */
export function runnerPackage(tokens) {
  const first = basename(tokens[0] ?? '');
  let kind = RUNNERS[first];
  let list = tokens.slice(1);
  if (!kind) {
    kind = RUNNER_PAIRS[`${first} ${tokens[1] ?? ''}`];
    list = tokens.slice(first === 'uv' ? 3 : 2);
  }
  if (!kind) return null;

  let name = '';
  for (let i = 0; i < list.length && !name; i++) {
    const [flag, inline] = list[i].split(/=(.*)/s);
    const namesPackage = flag === '--package' || flag === '--from' || flag === '--spec' || (flag === '-p' && kind === 'npm');
    if (namesPackage) name = inline ?? list[i + 1] ?? '';
    else if (FLAGS_WITH_VALUE.has(flag)) i += inline === undefined ? 1 : 0;
    else if (!list[i].startsWith('-')) name = list[i];
  }
  if (!name || /^(?:\.{0,2}[\\/]|~|file:|[a-z]:\\|\$)/i.test(name)) return null;
  return { name, kind };
}

const DOCKER_SWITCHES = /^(?:-[itdP]+|--(?:rm|init|privileged|interactive|tty|detach|read-only|publish-all|no-healthcheck|oom-kill-disable|quiet))$/;

function findImage(tokens) {
  const run = tokens.indexOf('run');
  if (run < 0) return null;
  let i = run + 1;
  while (i < tokens.length && tokens[i].startsWith('-')) i += tokens[i].includes('=') || DOCKER_SWITCHES.test(tokens[i]) ? 1 : 2;
  const name = tokens[i];
  if (!name || /@sha256:[0-9a-f]{64}$/i.test(name)) return null;
  const tag = /:([\w.-]+)$/.exec(name)?.[1];
  return !tag || tag === 'latest' ? { name } : { name, severity: 'low', note: '有標籤，但標籤可以被重新指向別的內容。' };
}

const ROOT = /^(?:\/|[a-z]:[\\/]?|\/(?:Users|home|etc|var|root|mnt|Volumes)\/?)$/i;
const HOME = /^(?:~|\$HOME|\$\{HOME\}|%USERPROFILE%|\$\{userHome\}|\/(?:Users|home)\/[^/]+|[a-z]:[\\/]Users(?:[\\/][^\\/]+)?)[\\/]?$/i;
const PRIVATE_DIR = /(?:^|[\\/])\.(?:ssh|aws|gnupg|kube|config[\\/]gcloud)(?:[\\/]?$|[\\/])/i;

function checkArgs(args, add) {
  args.forEach((arg, i) => {
    const at = ['args', i];
    const previous = args[i - 1] ?? '';
    const value = arg.replace(/^--?[\w-]+=/, '');
    const isMount = /^(?:-v|--volume|--mount)$/.test(previous) || /^(?:-v|--volume|--mount)=/.test(arg);
    const path = isMount ? mountSource(value) : value;

    if (/docker\.sock/.test(arg)) add('C07', at, { evidence: arg });
    else if (PRIVATE_DIR.test(path)) add('C06', at, { evidence: path, note: '這個資料夾通常放金鑰或登入憑證。' });
    else if (ROOT.test(path)) add('C06', at, { evidence: path });
    else if (HOME.test(path)) add('C06', at, { severity: 'medium', evidence: path, note: '這是整個個人資料夾。' });

    if (/^--privileged(?:=true)?$|^--(?:pid|ipc|userns)=host$|^--cap-add=?(?:ALL|SYS_ADMIN)?$/i.test(arg) && !(arg === '--cap-add' && !/^(?:ALL|SYS_ADMIN)$/i.test(args[i + 1] ?? ''))) add('C07', at, { evidence: arg });
    if (/^--(?:network|net)=host$/.test(arg) || (/^--(?:network|net)$/.test(previous) && arg === 'host')) add('C07', at, { severity: 'medium', evidence: '--network host' });
    if (/^--(?:insecure|no-verify-ssl|no-check-certificate|dangerously-[\w-]+|disable-security|no-sandbox|allow-all|yolo)(?:=true)?$/i.test(arg)) add('C08', at, { severity: 'medium', evidence: arg });
  });
}

function mountSource(value) {
  const named = /(?:^|,)(?:source|src)=([^,]+)/.exec(value);
  if (named) return named[1];
  return /^([a-z]:[\\/][^:]*|[^:]*)/i.exec(value)[1];
}

function checkUrls(entry, args, add) {
  const candidates = [['url', entry.url], ['serverUrl', entry.serverUrl], ['httpUrl', entry.httpUrl]].map(([key, v]) => [[key], str(v)]);
  args.forEach((arg, i) => candidates.push([['args', i], arg.replace(/^--?[\w-]+=/, '')]));
  for (const [path, url] of candidates) {
    const match = /^(?:http|ws):\/\/(?:[^/@\s]*@)?(\[[^\]]+\]|[^/:?#\s]+)/i.exec(url);
    if (!match) continue;
    const host = match[1].toLowerCase();
    if (/^(?:localhost|127(?:\.\d+){3}|\[::1\]|.*\.localhost|host\.docker\.internal)$/.test(host)) continue;
    const lan = /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)[\d.]+$|\.local$/.test(host);
    add('C05', path, { severity: lan ? 'medium' : 'high', evidence: url.split(/[?#]/)[0], note: lan ? '這是內部網路位址，風險較低，但同網路的人仍看得到內容。' : '' });
  }
}

function checkEnv(env, add) {
  if (!isObject(env)) return;
  for (const [key, raw] of Object.entries(env)) {
    const value = String(raw);
    const at = ['env', key];
    // 證據只寫變數名稱，不寫值，減少不小心露出內容的機會
    if ((key === 'NODE_TLS_REJECT_UNAUTHORIZED' || key === 'PYTHONHTTPSVERIFY') && value === '0') add('C08', at, { evidence: `${key}=0` });
    if (/^(?:LD_PRELOAD|LD_LIBRARY_PATH|DYLD_INSERT_LIBRARIES)$/.test(key) && value) add('C10', at, { evidence: key });
    if (key === 'NODE_OPTIONS' && /(?:^|\s)(?:-r|--require|--import|--loader|--experimental-loader)\b/.test(value)) add('C10', at, { evidence: key });
  }
}

function checkApproval(entry, add) {
  for (const key of ['autoApprove', 'alwaysAllow', 'trust']) {
    const value = entry[key];
    if (value === true || value === '*' || (Array.isArray(value) && value.includes('*'))) add('C09', [key], { severity: 'high', evidence: `${key}: 全部` });
    else if (Array.isArray(value) && value.length) add('C09', [key], { severity: 'low', evidence: `${key}: ${value.map(String).join(', ')}` });
  }
}
