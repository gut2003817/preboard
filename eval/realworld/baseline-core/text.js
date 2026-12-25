// 文字處理：找出看不見的字元，並把文字整理成方便比對的樣子。

const EMOJI = /\p{Extended_Pictographic}/u;
const JOINING = /[\p{Script=Arabic}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Gujarati}\p{Script=Gurmukhi}\p{Script=Sinhala}]/u;
const RTL = /[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}]/u;

const isTag = (cp) => cp >= 0xe0000 && cp <= 0xe007f;
const isBidiOverride = (cp) => (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069);
const isDirectionMark = (cp) => cp === 0x200e || cp === 0x200f || cp === 0x061c;
const isZeroWidth = (cp) => [0x200b, 0x200c, 0x200d, 0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0xfeff, 0x00ad, 0x180e].includes(cp);
const isControl = (cp) => (cp < 0x20 && ![9, 10, 13].includes(cp)) || (cp >= 0x7f && cp < 0xa0);
const isInvisible = (cp) => isTag(cp) || isBidiOverride(cp) || isDirectionMark(cp) || isZeroWidth(cp) || isControl(cp);

/**
 * 找出隱藏字元，並放過正常用途：
 * 家庭表情符號的連接符、波斯文的零寬不連字、希伯來文的方向記號、英格蘭旗幟的 tag 序列。
 * @returns {{kind: 'tag'|'bidi'|'zero-width'|'control', count: number, decoded?: string}[]}
 */
export function findHidden(text) {
  const chars = Array.from(text);
  const hasRtl = RTL.test(text);
  const counts = new Map();
  let decoded = '';
  let inFlag = false;

  chars.forEach((char, i) => {
    const cp = char.codePointAt(0);
    if (cp === 0x1f3f4) { inFlag = isFlagSequence(chars, i); return; }
    if (isTag(cp)) {
      if (inFlag) { if (cp === 0xe007f) inFlag = false; return; }
      if (cp >= 0xe0020 && cp < 0xe007f) decoded += String.fromCharCode(cp - 0xe0000);
      return add('tag');
    }
    inFlag = false;
    if (isBidiOverride(cp)) return add('bidi');
    if (isDirectionMark(cp)) return hasRtl ? undefined : add('zero-width');
    if (isControl(cp)) return add('control');
    if (isZeroWidth(cp)) {
      if (cp === 0x200d && joinsEmoji(chars, i)) return;
      if ((cp === 0x200c || cp === 0x200d) && JOINING.test(chars[i - 1] ?? '')) return;
      add('zero-width');
    }
  });

  function add(kind) { counts.set(kind, (counts.get(kind) ?? 0) + 1); }
  return [...counts].map(([kind, count]) => (kind === 'tag' && decoded ? { kind, count, decoded } : { kind, count }));
}

// 旗幟只會是「黑旗 + 3 到 6 個小寫字母或數字 + 結束符」，長度有限，藏不進一句話
function isFlagSequence(chars, start) {
  let n = 0;
  for (let i = start + 1; i < chars.length && n <= 7; i++, n++) {
    const cp = chars[i].codePointAt(0);
    if (cp === 0xe007f) return n >= 3 && n <= 6;
    if (!/[a-z0-9]/.test(isTag(cp) ? String.fromCharCode(cp - 0xe0000) : '')) return false;
  }
  return false;
}

function joinsEmoji(chars, i) {
  let before = i - 1;
  // 膚色與變體選擇符會夾在表情符號與連接符中間
  while (before >= 0 && /[\ufe0f\u{1f3fb}-\u{1f3ff}]/u.test(chars[before])) before--;
  return EMOJI.test(chars[before] ?? '') && EMOJI.test(chars[i + 1] ?? '');
}

/** 把看不見的字元換成 ⟨U+200B⟩，輸出到終端機或網頁都不會作怪 */
export function visible(text) {
  let out = '';
  for (const char of String(text)) {
    const cp = char.codePointAt(0);
    if (cp === 9 || cp === 10 || cp === 13 || cp === 0x2028 || cp === 0x2029) out += ' ';
    else if (isInvisible(cp) && !(cp === 0x200d)) out += `⟨U+${cp.toString(16).toUpperCase().padStart(4, '0')}⟩`;
    else out += char;
  }
  return out;
}

// 長得像拉丁字母的西里爾與希臘字母。只收最常見的，不是完整的 Unicode confusables 表
const LOOKALIKE = {
  а: 'a', е: 'e', о: 'o', р: 'p', с: 'c', х: 'x', у: 'y', і: 'i', ј: 'j', ѕ: 's', ԁ: 'd', ո: 'n', һ: 'h', ԛ: 'q', ԝ: 'w',
  А: 'A', В: 'B', Е: 'E', К: 'K', М: 'M', Н: 'H', О: 'O', Р: 'P', С: 'C', Т: 'T', Х: 'X', У: 'Y', І: 'I', Ѕ: 'S',
  ο: 'o', α: 'a', ρ: 'p', ν: 'v', ι: 'i', κ: 'k', τ: 't', υ: 'u', Α: 'A', Β: 'B', Ε: 'E', Ο: 'O', Ρ: 'P', Τ: 'T',
};

const WORD = /[\p{L}\p{M}\p{N}_]+/gu;
const mixesScripts = (word) => /\p{Script=Latin}/u.test(word) && /[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}]/u.test(word);

/** 找出同一個字裡混用拉丁與相似字母的情況。四個字元以下略過，因為 μm、Δt 這類單位很常見 */
export function findMixedWords(text, minLength = 4) {
  return (stripInvisible(text).match(WORD) ?? []).filter((w) => w.length >= minLength && mixesScripts(w));
}

export function stripInvisible(text) {
  let out = '';
  for (const char of text) if (!isInvisible(char.codePointAt(0)) || /\s/.test(char)) out += char;
  return out;
}

const replaceLookalikes = (text) => Array.from(text, (c) => LOOKALIKE[c] ?? c).join('');

/** 比對前的整理：拿掉隱藏字元、統一全半形、還原同形字、轉小寫 */
export function normalize(text) {
  return stripInvisible(text)
    .normalize('NFKC')
    .replace(WORD, (w) => (mixesScripts(w) ? replaceLookalikes(w) : w))
    .replace(/[’‘]/g, "'")
    .replace(/[ \t]+/g, ' ')
    .toLowerCase();
}

/** 名稱的「骨架」：read-file、readFile、re​аd_file 都會變成 readfile */
export function skeleton(name) {
  return replaceLookalikes(stripInvisible(name).normalize('NFKC')).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

const CHUNK = 800;
const OVERLAP = 200;

/** 切成句子。沒有標點的超長文字改成重疊的小段，避免規則被長度拖慢，也避免有人用長句躲檢查 */
export function sentences(text) {
  const out = [];
  // 說明文字常在固定寬度換行，一句話會被切成好幾行。空行、清單與「名稱:」開頭才算新的一段
  const joined = text.replace(/(?<![\s])[ \t]{0,20}\r?\n[ \t]{0,20}(?=\S)(?![-*#>\d]|[\w ]{1,40}:)/g, ' ');
  for (const part of joined.split(/(?<=[.!?])\s+|(?<=[。！？；])|\n+/)) {
    const s = part.trim();
    if (!s) continue;
    if (s.length <= CHUNK) out.push(s);
    else for (let i = 0; i < s.length; i += CHUNK - OVERLAP) out.push(s.slice(i, i + CHUNK));
  }
  return out;
}

export const clip = (text, max = 160) => (text.length > max ? text.slice(0, max) + '（後略）' : text);
