// SARIF 2.1.0，GitHub code scanning 會把每一筆標在對應的檔案與行數。

import { RULES } from './catalog.js';

const LEVEL = { high: 'error', medium: 'warning', low: 'note', info: 'note' };
// GitHub 用這個分數顯示 high、medium、low
const SCORE = { high: '8.0', medium: '5.0', low: '3.0', info: '1.0' };

/** @param files {{config?: string, tools: string[], lock?: string}} 檔案的相對路徑 */
export function toSarif(report, files, version = '0.0.0') {
  const used = [...new Set(report.findings.map((f) => f.id))].sort();
  const uriOf = (where) => (where.source === 'tools' ? files.tools[where.input] : files[where.source]) ?? files.config ?? files.tools[0];
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [{
      tool: { driver: {
        name: 'Preboard',
        version,
        rules: used.map((id) => ({
          id,
          shortDescription: { text: RULES[id].title },
          fullDescription: { text: RULES[id].why },
          help: { text: RULES[id].fix },
          defaultConfiguration: { level: LEVEL[RULES[id].severity] },
          properties: { 'security-severity': SCORE[RULES[id].severity], tags: ['security', 'mcp'] },
        })),
      } },
      results: report.findings.map((f) => ({
        ruleId: f.id,
        ruleIndex: used.indexOf(f.id),
        level: LEVEL[f.severity],
        message: { text: plain([subject(f), f.title, f.evidence, f.note, f.fix].filter(Boolean).join('。')) },
        locations: [{
          physicalLocation: { artifactLocation: { uri: encodeURI(uriOf(f.where).replace(/\\/g, '/')) }, region: { startLine: f.where.line } },
          logicalLocations: [{ fullyQualifiedName: f.where.path || '/' }],
        }],
      })),
    }],
  };
}

const subject = (f) => [f.where.server, f.where.tool].filter(Boolean).join(' / ');
// SARIF 訊息裡的方括號與大括號有特殊意義（連結、佔位符），不可信的內容要跳脫
const plain = (text) => text.replace(/\\/g, '\\\\').replace(/([[\]])/g, '\\$1').replace(/\{/g, '{{').replace(/\}/g, '}}');
