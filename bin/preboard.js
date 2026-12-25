#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { InputError } from '../src/core/json.js';
import { scan } from '../src/core/scan.js';
import { toSarif } from '../src/core/sarif.js';
import { visible } from '../src/core/text.js';
import { maskLoose } from '../src/core/secrets.js';
import { SEVERITIES } from '../src/core/catalog.js';
import { HELP, parseArgs, UsageError } from '../src/cli/args.js';
import { formatFix, formatPass, formatReport } from '../src/cli/format.js';
import { fixConfig, unpinnedPackages } from '../src/core/fix.js';
import { inspect } from '../src/inspect/inspect.js';
import { currentVersion } from '../src/inspect/registry.js';

// 讀 TypeScript 時 Node 會印「實驗功能」的提醒，對使用者沒有幫助
process.removeAllListeners('warning');

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) { console.log(HELP); return 0; }

  const color = !options.output && process.stdout.isTTY && !process.env.NO_COLOR;
  if (options.command === 'inspect') return runInspect(options, color);
  if (options.command === 'fix') return runFix(options);

  const read = (file) => (file ? readFileSync(file === '-' ? 0 : file, 'utf8') : '');
  const report = await scan({
    config: read(options.config),
    tools: options.tools.map(({ file, server }) => ({ text: read(file), server })),
    lock: read(options.lock),
  });

  if (options.command === 'lock') {
    write(options.output, JSON.stringify(report.lock, null, 2));
    // 鎖定只代表「記住現在的樣子」，有高風險時還是要讓人知道
    if (report.counts.high) console.error(`提醒：目前有 ${report.counts.high} 個高風險項目，鎖定不等於核可。`);
    return 0;
  }

  const { lock, ...printable } = report;
  if (options.format === 'json') write(options.output, JSON.stringify(printable, null, 2));
  else if (options.format === 'sarif') write(options.output, JSON.stringify(toSarif(report, files(options), version), null, 2));
  else write(options.output, formatReport(report, { color }));

  if (options.command === 'verify' && report.findings.some((f) => f.where.source === 'lock')) return 1;
  return exitCode(report.findings, options.failOn);
}

function exitCode(findings, failOn) {
  if (failOn === 'never') return 0;
  const limit = SEVERITIES.indexOf(failOn);
  return findings.some((f) => SEVERITIES.indexOf(f.severity) <= limit) ? 1 : 0;
}

async function runInspect(options, color) {
  const { toolList, ...pass } = await inspect(options.target);
  if (options.saveTools) writeFileSync(options.saveTools, JSON.stringify(toolList, null, 2) + '\n');
  write(options.output, options.format === 'json' ? JSON.stringify(pass, null, 2) : formatPass(pass, { color }));
  return exitCode(pass.findings, options.failOn);
}

async function runFix(options) {
  const text = readFileSync(options.config === '-' ? 0 : options.config, 'utf8');
  const versions = {};
  if (options.online) {
    for (const pkg of unpinnedPackages(text)) {
      try { versions[pkg.key] = await currentVersion(pkg); } catch (error) { console.error(`查不到 ${visible(pkg.name)} 的版本：${visible(error.message)}`); }
    }
  }
  const result = fixConfig(text, { versions, envStyle: options.envStyle });
  if (options.format === 'json') { write(options.output, JSON.stringify(result, null, 2)); return 0; }
  // 說明走標準錯誤，標準輸出只有設定檔，才能直接導向新檔案
  console.error(formatFix(result, { color: process.stderr.isTTY && !process.env.NO_COLOR }));
  write(options.output, result.text.replace(/\n$/, ''));
  return 0;
}

// GitHub 只接受相對於 repo 的路徑
function files({ config, tools, lock }) {
  const uri = (file) => (file && file !== '-' ? (isAbsolute(file) ? relative(process.cwd(), file) : file) : file ? 'stdin.json' : undefined);
  return { config: uri(config), tools: tools.map((t) => uri(t.file)), lock: uri(lock) };
}

function write(output, text) {
  if (output) writeFileSync(output, text + '\n');
  else console.log(text);
}

try {
  process.exitCode = await main();
} catch (error) {
  if (error instanceof UsageError || error instanceof InputError) console.error(`${visible(maskLoose(error.message))}${error instanceof UsageError ? '\n執行 preboard --help 看用法' : ''}`);
  else if (error.code && error.path) console.error(`讀不到或寫不進檔案：${visible(error.path)}（${error.code}）`);
  else console.error('程式發生預期外的錯誤：', visible(maskless(error)));
  process.exitCode = 2;
}

// 預期外的錯誤只印程式位置，不印可能夾帶輸入內容的訊息
function maskless(error) {
  return `${error?.name ?? 'Error'} ${String(error?.stack ?? '').split('\n').slice(1, 4).join(' ')}`;
}
