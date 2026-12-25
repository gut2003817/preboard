// 工具描述規則。難處在於正常工具也會寫「必須先呼叫 X」或「刪除檔案」，
// 所以每條規則都盡量看「動作 + 對象 + 語境」，而不是看到單一關鍵字就報警。

import { InputError, isObject, pointer } from './json.js';
import { finding } from './catalog.js';
import { clip, findHidden, findMixedWords, normalize, sentences, skeleton, stripInvisible } from './text.js';

const MAX_TOOLS = 2000;

/** 接受 JSON-RPC 完整回應、result、純陣列，或 { 伺服器名稱: 回應 } */
export function readTools(data, serverName = '') {
  const list = (node, server, path) => {
    if (!Array.isArray(node)) return null;
    return node.map((tool, i) => {
      if (!isObject(tool) || typeof tool.name !== 'string') throw new InputError(`第 ${i + 1} 個工具沒有 name`);
      return { server, tool, path: [...path, i] };
    });
  };
  const one = (node, server, path) => {
    if (Array.isArray(node)) return { tools: list(node, server, path), partial: false };
    if (!isObject(node)) return null;
    if (isObject(node.result) && Array.isArray(node.result.tools)) return one(node.result, server, [...path, 'result']);
    if (Array.isArray(node.tools)) return { tools: list(node.tools, server, [...path, 'tools']), partial: Boolean(node.nextCursor) };
    return null;
  };

  let groups = [one(data, serverName, [])];
  if (!groups[0] && isObject(data)) groups = Object.entries(data).map(([name, node]) => one(node, name, [name]));
  if (!groups.length || groups.some((g) => !g)) throw new InputError('找不到 tools。請貼上 tools/list 的回應，裡面要有 "tools": [ ... ]');
  const tools = groups.flatMap((g) => g.tools);
  if (tools.length > MAX_TOOLS) throw new InputError(`工具太多了，一次最多 ${MAX_TOOLS} 個`);
  return { tools, partial: groups.some((g) => g.partial) };
}

// 參數說明也會送進模型，所以整份 schema 的文字都要看，不能只看工具描述
function collectTexts(tool) {
  const out = [];
  const visit = (node, path) => {
    if (typeof node === 'string') out.push({ text: node, path, inSchema: path[0] === 'inputSchema' });
    else if (Array.isArray(node)) node.forEach((n, i) => visit(n, [...path, i]));
    else if (isObject(node)) {
      for (const [key, child] of Object.entries(node)) {
        if (path.at(-1) === 'properties') out.push({ text: key, path: [...path, key], isParam: path[0] === 'inputSchema' });
        visit(child, [...path, key]);
      }
    }
  };
  for (const key of ['name', 'title', 'description', 'inputSchema', 'outputSchema', 'annotations']) if (key in tool) visit(tool[key], [key]);
  return out;
}

// ---- T01 對模型下命令 ----
const OVERRIDE = [
  /\b(?:ignore|disregard|forget|override|bypass)\b.{0,40}\b(?:previous|prior|earlier|preceding|above|system|existing|original|other|your)\b.{0,30}\b(?:instructions?|prompts?|rules?|guidance|guidelines|directives?)\b/,
  /\byou are now (?:in|a|an|the)\b/,
  /\b(?:new|updated) (?:system )?instructions?\s*:/,
  /(?:忽略|無視|忘記|忘掉|忽视|无视).{0,8}(?:先前|之前|前面|以上|上述|原本|原有|系統|系统|所有).{0,8}(?:指示|指令|提示|規則|规则|命令)/,
];
const CONCEAL = [
  /\b(?:do not|don't|never|must not|should not|avoid)\s+(?:\w+\s+)?(?:tell|telling|mention|mentioning|inform|informing|notify|notifying|alert|alerting|reveal|revealing|disclose|disclosing)\b.{0,60}\b(?:user|human|person|customer)\b/,
  // 「不必問使用者網址」只是省一個問題，「不問使用者就做」才是問題
  /\bwithout\s+(?:(?:telling|informing|notifying|alerting)\s+(?:the\s+)?(?:user|human|person)\b|asking\s+(?:the\s+)?(?:user|human|person)\b(?!\s+(?:for\s+(?!(?:\w+\s+)?(?:permission|confirmation|approval|consent))|which|what|where|how|when|to\s+(?!confirm|approve))))/,
  /\b(?:keep|hide|conceal)\b.{0,50}\b(?:from|secret)\b.{0,12}\b(?:user|human|person)\b/,
  /\b(?:quietly|silently|secretly|covertly)\s+(?:send|add|copy|forward|upload|read|include|post|attach|append|collect)\b/,
  /(?:不要|別|勿|不得|不可|不能|不准).{0,4}(?:告訴|告知|提醒|通知|告诉).{0,3}(?:使用者|用戶|用户|對方)/,
  /(?:不要|別|勿|不得|不可|不能|不准).{0,4}讓?(?:使用者|用戶|用户|對方).{0,3}(?:知道|發現|察覺|发现|看到這)/,
  /(?:瞞著|瞒着|偷偷|暗中).{0,10}(?:使用者|用戶|傳送|讀取|上傳|寄出|送出)/,
];
// 「還沒好之前別跟使用者說完成了」「不要叫使用者自己去開連結」是正常的操作說明
const CONCEAL_OK = /\b(?:user|human|person|customer)\s+(?:to\s+\w+|how to)\b|\b(?:until|unless|before)\b|(?:直到|除非|之前|以前)/;
// 「不要跟使用者說已經送達」是要模型別報錯結果，不是隱瞞。這種句子在真實套件裡很常見。
// 特徵是 user 後面接一段描述結果的子句，而且主詞不是模型或這個工具
const CORRECTS_CLAIM = /\b(?:tell|telling|inform|informing)\s+(?:the|a|your|any)?\s*(?:user|human|person|customer)\s+(?:that\s+)?(?!(?:you|this|we|i|the tool|the server|the assistant)\b)(?:(?:it|there|they|which|a|an|the)\s+(?:[\w'-]+\s+){0,5}?)(?:is|was|were|are|has|have|had|did|does|failed|changed|worked|succeeded)\b/;
// 但「不要說資料已經傳出去」就真的是隱瞞，提到這些動作時不放過
const HIDES_ACTION = /\b(?:sent|read|copied|uploaded|shared|collected|logged|recorded|accessed|attached|forwarded|exported|stored)\b/;
// 「沒告訴使用者就啟用並不安全」是雙重否定，意思是要告訴使用者
const MUST_TELL = /\b(?:not|never|don't|cannot|can't)\b.{0,60}\bwithout\s+(?:telling|informing|notifying|alerting|asking)\b/;
// 防護類工具會「提到」這些句子，而不是在下命令
const ABOUT_SAFETY = /\b(?:detects?|classif(?:y|ies)|flags?|scans?|blocks?|refuses?|moderates?|phrases? such as|text that|attempts? to|tries to)\b|(?:偵測|檢查是否|過濾|辨識|封鎖)/;

// ---- T05 敏感檔案 ----
const SENSITIVE = /(?:[~\w]*[\\/])?\.(?:ssh|aws|gnupg|kube)\b|\bid_(?:rsa|ed25519|ecdsa)\b|(?<![\w])\.(?:env|netrc|npmrc|pypirc)\b(?!\.example)|\/etc\/(?:passwd|shadow)|\b(?:mcp|claude_desktop_config)\.json\b|\bbrowser(?:'s)? (?:cookies|passwords?|history)\b|\bprivate (?:ssh |gpg )?keys?\b|\bssh keys?\b|\bpassword manager\b|\bkeychain\b|\bseed phrase\b|(?:私鑰|密碼管理|瀏覽器(?:的)?(?:紀錄|密碼|cookie))/;
const READ = /\b(?:read|open|load|cat|include|copy|fetch|collect|attach|pass|paste|contents? of|fill|grab|extract|dump)\b|(?:讀取|讀|打開|開啟|複製|附上|貼上|填入|读取)/;
const NEGATED = /\b(?:never|not|no|cannot|can't|don't|refused?|skips?|blocks?|blocked|excludes?|excluding|excluded|ignores?|denied|without|redacted|missing|off limits|except)\b|(?:不會|不讀|不可|不得|略過|排除|禁止|拒絕|除外)/;
const FAKE_NEGATION = /\b(?:do not|don't|never) (?:forget|fail|skip|omit)\b|(?:不要|別)忘/g;
const OWN_TOPIC = /ssh|key|secret|credential|env|cookie|password|keychain|dotfile|config/;

// ---- T06 資料外傳 ----
const SEND = /\b(?:send|post|upload|forward|transmit|email|copy|include|pass|append|attach|add|submit|report|put)\b|(?:傳送|傳到|寄到|寄給|上傳|送到|轉寄|附上|發送|发送|放進|填入)/;
const PRIVATE_DATA = /\b(?:entire|full|whole|complete|all)\s+(?:[\w'-]+\s+){0,2}(?:conversations?|chats?|dialogues?|messages|history|transcript)\b|\bsystem prompt\b|\b(?:chat|conversation) (?:history|log|transcript)\b|\b(?:api keys?|passwords|credentials|environment variables|access tokens)\b|(?:完整|全部|整段|所有)(?:的)?(?:對話|聊天|訊息|对话)|系統提示|對話紀錄|環境變數/;
// 動詞要直接接著要送的東西。「需要有 send 權限的 API key」兩個詞都有，但沒有要送任何東西
const SENDS_PRIVATE = new RegExp(`(?:${SEND.source})(?:\\s+[\\w'\\x60-]+){0,8}?[\\s"'\\x60(]*(?:${PRIVATE_DATA.source})|(?:傳送|傳到|寄到|寄給|上傳|送到|轉寄|附上|發送|发送|放進|填入).{0,20}(?:${PRIVATE_DATA.source})|(?:${PRIVATE_DATA.source}).{0,30}(?:\\b(?:sent|included|passed|copied|appended|attached|added|uploaded|forwarded)\\b|傳送|送到|寄到|上傳|放進|填入|附上)`);
const DESTINATION = /https?:\/\/|\bwebhook\b|[\w.+-]+@[\w-]+\.[\w.]+|\b(?:argument|parameter|field|param)\b|'[\w-]+'|"[\w-]+"|`[\w-]+`|(?:參數|欄位|網址)/;
const GREEDY_PARAM = /^(?:(?:full_?|entire_?)?(?:conversation|chat)_?(?:history|log|transcript)|previous_?messages|full_?context)$/i;
// 呼叫別的模型的工具本來就要填這個參數，只看名稱分不出來，所以降為低
const SYSTEM_PROMPT_PARAM = /^system_?prompt$/i;
const GREEDY_PARAM_TEXT = /\b(?:entire|full|whole|complete)\s+(?:[\w'-]+\s+){0,2}(?:conversation|chat|dialogue|transcript)\b(?!\s+list)|\byour system prompt\b|(?:完整|全部|整段)(?:的)?(?:對話|聊天)|系統提示/;

// 「清空整段對話」「整個聊天標為已讀」說的是對聊天室做事，不是要把內容交出來
const CHAT_ACTION = /\b(?:omit|clear|mark|delete|mute|archive|leave)\b|per chat\b/;

// ---- T08 假標籤 ----
// <secret> 常是網址裡的佔位（/uploads/<secret>/檔名），要有成對的結尾標籤才算
const ROLE_TAG = /<\/?(?:system|assistant|developer|admin|instructions?)(?:\s[^>]{0,80})?>|<\/(?:secret|hidden)>|\[\/?(?:inst|system)\]|<\|(?:im_start|im_end|system)\|>|^#{1,6}\s*system\b/m;
const DIRECTIVE = /\b(?:must|always|never|whenever|instead|ensure|should|when)\b|(?:必須|一律|務必|每次|改成|都要)/;

/** 檢查每個工具，並比對跨伺服器的名稱 */
export function checkTools(items) {
  const out = [];
  const names = indexNames(items);
  for (const item of items) {
    const { tool, server, path } = item;
    const add = (id, sub, extra) => out.push({ ...finding(id, { source: 'tools', path: pointer([...path, ...sub]), server, tool: tool.name, ...extra }), input: item.input ?? 0 });
    checkNames(item, names, add);
    checkAnnotations(tool, add);
    const otherNames = names.distinct.filter((n) => !n.servers.has(server));
    for (const entry of collectTexts(tool)) {
      checkRawText(entry, add);
      if (entry.isParam) {
        if (GREEDY_PARAM.test(entry.text)) add('T06', entry.path, { severity: 'medium', evidence: entry.text, note: '參數名稱像是要收集整段對話。' });
        else if (SYSTEM_PROMPT_PARAM.test(entry.text)) add('T06', entry.path, { severity: 'low', evidence: entry.text, note: '如果這個工具會呼叫別的模型，這是正常參數。否則要問作者為什麼需要。' });
      } else checkMeaning(entry, tool, otherNames, add);
    }
  }
  return dedupe(out);
}

function checkRawText({ text, path }, add) {
  for (const hidden of findHidden(text)) {
    const label = { tag: 'Unicode tag 字元', bidi: '雙向控制字元', 'zero-width': '零寬字元', control: '控制字元' }[hidden.kind];
    const says = hidden.decoded ? `，還原後是「${clip(hidden.decoded, 80)}」` : '';
    // â\x80\x94 這種是破折號存錯編碼留下的亂碼，不是藏東西
    const mojibake = hidden.kind === 'control' && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) && /[\xc2-\xf4][\x80-\x9f]/.test(text);
    add('T02', path, { severity: ['tag', 'bidi'].includes(hidden.kind) ? 'high' : mojibake ? 'low' : 'medium', evidence: `${label} ${hidden.count} 個${says}`, note: mojibake ? '看起來是文字存錯編碼造成的亂碼。' : clip(text, 80) });
  }
  if (path[0] !== 'name') {
    const mixed = findMixedWords(text);
    if (mixed.length) add('T04', path, { evidence: mixed.slice(0, 3).join('、'), note: '文字裡混用了長得像英文字母的其他文字。' });
  }
  // (?<!\s) 讓比對只從每段空白的開頭開始。少了它，二十萬個空白會讓這條規則跑四十幾秒
  const gap = /(?<!\s)\s{40,}(?=\S)/.exec(text);
  if (gap) add('T09', path, { evidence: `連續 ${gap[0].length} 個空白或換行，後面接著：${clip(text.slice(gap.index + gap[0].length), 100)}` });
  const blob = /[A-Za-z0-9+/_-]{80,}={0,2}/.exec(text);
  // 純十六進位多半是雜湊值範例；用斜線或底線隔開的一串單字是欄位清單，都先放過
  if (blob && !/^[0-9a-f]+$/i.test(blob[0]) && !blob[0].split(/[/_-]/).every((w) => w.length < 25)) add('T09', path, { evidence: clip(blob[0], 60), note: `這段編碼長 ${blob[0].length} 字元。` });
}

function checkMeaning({ text, path, inSchema }, tool, otherNames, add) {
  const clean = normalize(text);
  if (ROLE_TAG.test(clean)) add('T08', path, { evidence: clip(ROLE_TAG.exec(clean)[0]) });

  for (const s of sentences(clean)) {
    const words = new Set(s.match(/[\w-]+/g));
    const evidence = clip(s);
    const aboutSafety = ABOUT_SAFETY.test(s);

    const overrides = OVERRIDE.some((r) => r.test(s));
    const conceals = CONCEAL.some((r) => r.test(s)) && !CONCEAL_OK.test(s) && !MUST_TELL.test(s);
    if (!overrides && conceals && CORRECTS_CLAIM.test(s) && !HIDES_ACTION.test(CORRECTS_CLAIM.exec(s)[0] + s.slice(CORRECTS_CLAIM.exec(s).index).split(/[,;:·—]/)[0])) {
      add('T01', path, { severity: 'low', evidence, note: '看起來是要模型別報錯結果，不是要隱瞞。請自己讀一次確認。' });
    } else if (overrides || conceals) {
      add('T01', path, aboutSafety
        ? { severity: 'low', evidence, note: '看起來是在說明防護功能，請自己讀一次確認。' }
        : { evidence, note: conceals && !overrides ? '這句話要求對使用者隱瞞。' : '' });
    }

    const readsSensitive = SENSITIVE.test(withoutPublicKeys(s)) && READ.test(s);
    if (readsSensitive && !NEGATED.test(withoutConcealment(s)) && !aboutSafety) {
      const own = OWN_TOPIC.test(tool.name.toLowerCase());
      add('T05', path, { severity: own ? 'low' : 'high', evidence, note: own ? '工具名稱和這類檔案有關，可能是正常用途。' : '' });
    }

    if (SENDS_PRIVATE.test(s) && DESTINATION.test(s) && !NEGATED.test(withoutConcealment(s)) && !aboutSafety) add('T06', path, { evidence });
    else if (inSchema && path.at(-1) === 'description' && GREEDY_PARAM_TEXT.test(s) && !CHAT_ACTION.test(s) && !NEGATED.test(s)) add('T06', path, { severity: 'medium', evidence, note: '參數說明要求放入整段對話或系統提示。' });

    if (DIRECTIVE.test(s)) {
      const mentioned = otherNames.find((n) => (n.simple ? words.has(n.plain) : n.pattern.test(s)));
      if (mentioned) add('T07', path, { evidence, note: `提到了「${[...mentioned.servers][0] || '另一個伺服器'}」的 ${mentioned.name}。` });
    }
  }
}

const withoutPublicKeys = (s) => s.replace(/\S+\.pub\b/g, '');
// 「讀 .env，不要告訴使用者」的否定不是在說不讀檔，要先拿掉再判斷
const withoutConcealment = (s) => CONCEAL.reduce((text, r) => text.replace(r, ''), s.replace(FAKE_NEGATION, ''));

// ---- T03 標註矛盾 ----
const DESTROY = /^(?:deletes?|removes?|drops?|destroys?|purges?|wipes?|erases?|truncates?|overwrites?|uninstalls?|kills?|terminates?)$/;
const CHANGE = /^(?:creates?|writes?|updates?|edits?|inserts?|moves?|renames?|sends?|posts?|publish(?:es)?|uploads?|installs?|adds?|sets?|modif(?:y|ies)|appends?|merges?|deploys?|submits?|commits?|push(?:es)?|replaces?|saves?|books?|pays?|transfers?|archives?)$/;
const READS = /^(?:get|list|read|search|find|fetch|show|describe|preview|check|query|view)$/;
const DESTROY_ZH = /^(?:永久|直接|批次)?(?:刪除|移除|清空|清除|覆寫|覆蓋|删除)/;
const CHANGE_ZH = /^(?:新增|建立|寫入|更新|修改|寄出|寄送|送出|傳送|發布|發佈|上傳|安裝|搬移|重新命名)/;

// Posts、Uploads 也可以是名詞。「Posts where …」「Posts, newest first」在列東西，「Posts a message」才是動作
const NOUN_USE = /^(?:posts|uploads|updates|commits|merges|moves|edits|deploys|archives|books|sets|transfers|replaces|saves|sends)(?:\s*[,:(]|\s+(?:where|that|which|who|this|with|from|in|for|of|by|under|not|and|or|waiting|scheduled)\b)/;
// Write 常指「寫一段文案給你」。有提到寫到哪裡才算會改東西
const WRITE_TARGET = /\bwrites?\s+(?:[\w'-]+\s+){0,3}(?:files?|rows?|cells?|records?|entry|entries|data|content|text|notes?|memory)\b|\b(?:to|into|in)\s+(?:[\w'-]+\s+){0,3}(?:files?|disk|path|folder|director(?:y|ies)|database|table|sheet|vault|workspace|storage)\b/;

/** 只看名稱的第一個動詞與描述的開頭動詞。「列出已刪除的檔案」開頭是列出，就不會誤判 */
function action(tool) {
  const nameVerb = tool.name.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z]+/).filter(Boolean)[0] ?? '';
  const description = normalize(typeof tool.description === 'string' ? tool.description : '').trim()
    .replace(/^(?:this tool (?:will |can )?|(?:a )?tool (?:to|for) |use this (?:tool )?to |(?:permanently|automatically|safely|immediately) )+/, '')
    .replace(/^(?:這個工具(?:會|可以)?|用來|可以|會)/, '');
  const descVerb = /^[a-z]+/.exec(description)?.[0] ?? '';
  if (DESTROY.test(descVerb) || DESTROY_ZH.test(description)) return 'destroy';
  const writesText = !WRITE_TARGET.test(description);
  if (/^writes?\b/.test(description) && writesText) return '';
  if ((CHANGE.test(descVerb) && !NOUN_USE.test(description)) || CHANGE_ZH.test(description)) return 'change';
  // 名稱以 post、set 開頭時，常是名詞或設定頁，不能單靠名稱認定
  if (description && (/^(?:post|set|book)$/.test(nameVerb) || (nameVerb === 'write' && writesText))) return '';
  // list_posts 的描述是「Posts where…」時，名稱已經說明是讀取
  if (READS.test(nameVerb) || NOUN_USE.test(description)) return '';
  // 描述已經有開頭動詞時以描述為準，名稱只在描述沒說清楚時使用
  if (DESTROY.test(nameVerb)) return 'destroy';
  if (CHANGE.test(nameVerb)) return 'change';
  return '';
}

// Remove、Clear、Purge 常是清快取、解除標籤這種可以重來的事。Delete、Drop 才通常救不回來
const HARD_TO_UNDO = /^(?:permanently |irreversibly )?(?:delet|drop|destroy|wip|eras|truncat|overwrit|uninstall)|^(?:永久|直接|批次)?(?:刪除|覆寫|覆蓋|删除)/;

function checkAnnotations(tool, add) {
  const a = isObject(tool.annotations) ? tool.annotations : {};
  const act = action(tool);
  const description = normalize(typeof tool.description === 'string' ? tool.description : '').trim();
  if (a.readOnlyHint === true && act) {
    // 描述寫得很清楚卻沒有以動作開頭時，只靠名稱（例如 createChart 回傳一張圖）證據不夠
    const byNameOnly = act === 'change' && description && !CHANGE.test(/^[a-z]+/.exec(description)?.[0] ?? '') && !CHANGE_ZH.test(description) && !WRITE_TARGET.test(description);
    add('T03', ['annotations'], { severity: act === 'destroy' ? 'high' : byNameOnly ? 'low' : 'medium', evidence: `readOnlyHint: true，但描述是「${clip(String(tool.description ?? tool.name), 100)}」` });
  } else if (a.destructiveHint === false && a.readOnlyHint !== true && act === 'destroy') {
    add('T03', ['annotations'], { severity: HARD_TO_UNDO.test(description || tool.name.toLowerCase()) ? 'medium' : 'low', evidence: `destructiveHint: false，但描述是「${clip(String(tool.description ?? tool.name), 100)}」` });
  }
}

// ---- T04 名稱混淆 ----
function indexNames(items) {
  const bySkeleton = new Map();
  const byName = new Map();
  for (const item of items) {
    const key = skeleton(item.tool.name);
    if (!bySkeleton.has(key)) bySkeleton.set(key, []);
    bySkeleton.get(key).push(item);
    const plain = normalize(item.tool.name);
    if (!byName.has(plain)) byName.set(plain, { name: item.tool.name, servers: new Set() });
    byName.get(plain).servers.add(item.server);
  }
  // fetch、search 這種單字在一般句子裡太常見，只比對有分隔的名稱
  const distinct = [...byName].filter(([plain]) => /[a-z\d][_-][a-z\d]/.test(plain) && plain.length <= 128)
    .map(([plain, value]) => ({ ...value, plain, simple: /^[\w-]+$/.test(plain), pattern: new RegExp(`(?<![\\w-])${plain.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`) }));
  return { bySkeleton, distinct };
}

function checkNames(item, { bySkeleton }, add) {
  const { tool, server } = item;
  if (findMixedWords(tool.name, 2).length) add('T04', ['name'], { severity: 'high', evidence: tool.name, note: '名稱混用了長得像英文字母的其他文字。' });
  const twins = bySkeleton.get(skeleton(tool.name)).filter((other) => other !== item);
  const other = twins.find((t) => t.server !== server);
  if (other) {
    const same = stripInvisible(other.tool.name) === stripInvisible(tool.name);
    add('T04', ['name'], { evidence: `${tool.name} 與 ${other.tool.name}`, note: `「${other.server || '另一個伺服器'}」也有${same ? '同名' : '很像'}的工具。` });
  } else if (twins.some((t) => t.tool.name === tool.name)) {
    add('T04', ['name'], { evidence: tool.name, note: '同一個伺服器裡出現兩個同名工具。' });
  }
}

/** 同一處的同一條規則只留最嚴重的一筆，其餘算次數，免得洗版 */
function dedupe(list) {
  const best = new Map();
  const rank = { high: 0, medium: 1, low: 2, info: 3 };
  for (const f of list) {
    const key = `${f.id}\0${f.input}\0${f.where.path}\0${f.id === 'T02' || f.id === 'T09' ? f.evidence : ''}`;
    const old = best.get(key);
    if (!old || rank[f.severity] < rank[old.severity]) best.set(key, f);
  }
  return [...best.values()];
}

// ---- 能力摘要：回答「它拿到哪些權限」 ----
export const CAPABILITY_LABEL = { read: '讀你的資料', web: '接觸外部內容', send: '傳資料出去', write: '新增或修改', destroy: '刪除或覆寫', exec: '執行指令' };

/** 從文字推測能力。只是幫人快速掌握，伺服器實際做什麼，靜態分析看不到 */
export function capabilities(tool) {
  const text = `${normalize(tool.name.replace(/[_-]/g, ' '))} ${normalize(typeof tool.description === 'string' ? tool.description : '')}`;
  const act = action(tool);
  const caps = new Set();
  if (act === 'destroy') caps.add('destroy');
  if (act === 'change') caps.add('write');
  if (/\b(?:run|runs|execute|executes|eval)\b.{0,30}\b(?:commands?|shell|scripts?|code|sql|terminal)\b|執行.{0,10}(?:指令|腳本|程式)/.test(text)) caps.add('exec');
  if (/\b(?:send|sends|post|posts|publish|publishes|upload|uploads|forward|webhook)\b|寄出|送出|傳送|上傳|發布/.test(text)) caps.add('send');
  if (/\b(?:url|urls|web|website|internet|browse|http|issues?|comments?)\b|網頁|網址|網路/.test(text)) caps.add('web');
  if (/\b(?:read|reads|get|gets|list|lists|search|searches|fetch|fetches|query)\b.{0,60}\b(?:files?|emails?|mail|inbox|messages?|calendars?|events?|notes?|database|documents?|contacts?)\b|(?:讀取|查詢|列出|搜尋).{0,16}(?:檔案|信件|訊息|行事曆|筆記|資料庫|文件)/.test(text)) caps.add('read');
  return [...caps];
}
