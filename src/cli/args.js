// 命令列參數解析。抽成純函式，測試時不用真的開一個行程。

export class UsageError extends Error {}

export const HELP = `Preboard 登機前：裝 MCP 伺服器之前先檢查。不安裝、不啟動伺服器。

用法
  preboard inspect 套件名@版本      從 npm 下載來讀，也可以給資料夾或 .tgz
  preboard fix    --config 設定檔 -o 新設定檔
  preboard scan   --config 設定檔 --tools 工具清單
  preboard lock   --tools 工具清單 --config 設定檔 -o preboard.lock.json
  preboard verify --lock preboard.lock.json --tools 工具清單

選項
  --config 檔案          mcpServers 設定 JSON
  --tools [名稱=]檔案    tools/list 回應的 JSON，可以重複
  --lock 檔案            鎖定檔
  --save-tools 檔案      inspect 用。把取出的工具清單存成 JSON，可以給 lock 或網頁用
  --online               fix 用。到 npm 或 PyPI 查目前版本，會送出套件名稱
  --env-style 寫法       fix 用。plain 是 \${VAR}（預設，Claude Code），env 是 \${env:VAR}（Cursor）
  --json                 輸出 JSON
  --sarif                輸出 SARIF 2.1.0
  -o, --output 檔案      寫到檔案
  --fail-on 等級         high（預設）、medium、low、never
  -h, --help             顯示說明
檔案寫成 - 代表從標準輸入讀取。只有 inspect 與 fix --online 會連網。

結束代碼
  0  沒有達到 --fail-on 的項目
  1  有達到的項目，或 verify 發現任何變動
  2  用法錯誤或檔案讀不懂`;

export function parseArgs(argv) {
  const options = { command: 'scan', config: '', tools: [], lock: '', format: 'text', output: '', failOn: 'high', help: false, target: '', saveTools: '', online: false, envStyle: 'plain' };
  const rest = [...argv];
  if (['scan', 'lock', 'verify', 'inspect', 'fix'].includes(rest[0])) options.command = rest.shift();
  const take = (flag) => {
    const value = rest.shift();
    if (value === undefined || (value.startsWith('-') && value !== '-')) throw new UsageError(`${flag} 後面要接內容`);
    return value;
  };
  while (rest.length) {
    const flag = rest.shift();
    if (flag === '--config') options.config = take(flag);
    else if (flag === '--tools') options.tools.push(splitTools(take(flag)));
    else if (flag === '--lock') options.lock = take(flag);
    else if (flag === '--json') options.format = 'json';
    else if (flag === '--sarif') options.format = 'sarif';
    else if (flag === '-o' || flag === '--output') options.output = take(flag);
    else if (flag === '--fail-on') options.failOn = take(flag);
    else if (flag === '-h' || flag === '--help') options.help = true;
    else if (flag === '--save-tools') options.saveTools = take(flag);
    else if (flag === '--online') options.online = true;
    else if (flag === '--env-style') options.envStyle = take(flag);
    else if (options.command === 'inspect' && !flag.startsWith('-') && !options.target) options.target = flag;
    else throw new UsageError(`看不懂的選項：${flag}`);
  }
  if (options.help) return options;
  if (!['high', 'medium', 'low', 'never'].includes(options.failOn)) throw new UsageError('--fail-on 只能是 high、medium、low 或 never');
  if (options.saveTools && options.command !== 'inspect') throw new UsageError('--save-tools 只用在 inspect');
  if (options.online && options.command !== 'fix') throw new UsageError('--online 只用在 fix');
  if (!['plain', 'env'].includes(options.envStyle)) throw new UsageError('--env-style 只能是 plain 或 env');
  if (options.command === 'inspect') {
    if (!options.target) throw new UsageError('inspect 後面要接套件名@版本、資料夾或 .tgz');
    if (options.config || options.tools.length || options.lock || options.format === 'sarif') throw new UsageError('inspect 只能搭配 --json、--save-tools、-o 與 --fail-on');
    return options;
  }
  if (options.command === 'fix') {
    if (!options.config) throw new UsageError('fix 需要 --config');
    if (options.tools.length || options.lock || options.format === 'sarif') throw new UsageError('fix 只能搭配 --online、--env-style、--json 與 -o');
    if (options.output && options.output === options.config) throw new UsageError('請寫到新的檔案，確認過再自己換掉原檔');
    return options;
  }
  if (!options.config && !options.tools.length) throw new UsageError('至少要給 --config 或 --tools');
  if (options.command === 'verify' && !options.lock) throw new UsageError('verify 需要 --lock');
  if (options.command !== 'verify' && options.lock) throw new UsageError('--lock 只用在 verify');
  if ([options.config, options.lock, ...options.tools.map((t) => t.file)].filter((f) => f === '-').length > 1) throw new UsageError('標準輸入只能用一次');
  return options;
}

// files=tools.json 的等號前是伺服器名稱；./a=b.json 這種路徑不拆
function splitTools(value) {
  const match = /^([^=\\/]+)=(.+)$/.exec(value);
  return match ? { server: match[1], file: match[2] } : { server: '', file: value };
}
