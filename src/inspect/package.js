// 把一個套件的文字內容整理成「登機證」需要的資料。輸入是記憶體裡的檔案，不碰磁碟與網路。

import { InputError, isObject } from '../core/json.js';
import { loadModules } from './modules.js';
import { extractTools } from './tools.js';
import { findSignals } from './signals.js';

const MCP_LIBRARY = /^@modelcontextprotocol\/|^(?:fastmcp|mcp-framework|xmcp|tmcp|mcp-handler|mcp-use|@mastra\/mcp|muppet)$/;

export function readPackage({ files, entries = [], unsafe = [], skipped = [] }) {
  let manifest;
  try { manifest = JSON.parse((files.get('package.json') ?? '').replace(/^\ufeff/, '')); } catch { manifest = null; }
  if (!isObject(manifest)) throw new InputError('找不到能讀的 package.json。目前只支援 npm 套件');
  const { modules, stats } = loadModules(files, manifest);
  const found = extractTools(files, modules);
  const { signals, env, hosts, install } = findSignals(files, modules, manifest);
  const dependencies = Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies });
  return {
    name: String(manifest.name ?? ''),
    version: String(manifest.version ?? ''),
    fileCount: entries.length || files.size,
    usesMcp: [...dependencies, ...Object.keys({ ...manifest.devDependencies, ...manifest.peerDependencies })].some((d) => MCP_LIBRARY.test(d)),
    dependencies,
    tools: found.tools,
    variants: found.variants,
    unresolved: found.unresolved,
    signals, env, hosts, install, unsafe,
    // 沒看到的部分要說清楚，不能讓人以為全部檢查過
    blind: {
      failed: stats.failed,
      typescript: stats.typescript,
      tooLarge: [...stats.tooLarge, ...skipped.map((s) => s.path)],
      nativeFiles: entries.filter((e) => /\.(?:node|wasm|so|dll|dylib|exe)$/i.test(e.path)).map((e) => e.path),
      parsed: stats.parsed,
    },
  };
}

/** README 裡的設定範例。使用者會照貼，所以也值得檢查 */
export function readmeConfigs(files) {
  const out = [];
  for (const [path, text] of files) {
    if (!/^readme(?:\.md|\.markdown)?$/i.test(path)) continue;
    for (const [, block] of text.matchAll(/```(?:jsonc?|json5)?[^\n]*\n([\s\S]*?)```/gi)) if (/"(?:mcpServers|servers)"\s*:/.test(block)) out.push(block);
  }
  return out;
}
