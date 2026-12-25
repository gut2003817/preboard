import test from 'node:test';
import assert from 'node:assert/strict';
import { InputError, lineAt, parseJson } from '../src/core/json.js';
import { findHidden, findMixedWords, normalize, sentences, skeleton, visible } from '../src/core/text.js';

test('解析結果和 JSON.parse 一致', () => {
  for (const text of ['{"a":[1,-2.5e3,true,null,"\\u4e2d\\n"],"b":{"c":""}}', '[]', '"x"', ' {"":{"~/":1}} ']) {
    assert.deepEqual(parseJson(text).value, JSON.parse(text));
  }
});

test('容許註解與結尾逗號，但字串裡的 // 不是註解', () => {
  assert.deepEqual(parseJson('{ // 說明\n "url": "https://a.b//c", /* x */ "n": [1,2,], }').value, { url: 'https://a.b//c', n: [1, 2] });
});

test('位置可以對回行號，鍵名裡的斜線會跳脫', () => {
  const text = '{\n  "a/b": {\n    "c": [\n      1,\n      "x"\n]}}';
  assert.equal(lineAt(text, parseJson(text).positions.get('/a~1b/c/1')), 5);
});

test('回報重複的鍵，而且 __proto__ 不會污染原型', () => {
  assert.deepEqual(parseJson('{"a":1,"a":2}').duplicates, ['/a']);
  const { value } = parseJson('{"__proto__":{"polluted":true}}');
  assert.equal(value.polluted, undefined);
  assert.equal({}.polluted, undefined);
});

test('壞掉的輸入會說明在第幾行，不會無限執行', () => {
  for (const bad of ['', '{', '[1 2]', '{"a"}', '"abc', '{"a":1} x', '/* x', '[' .repeat(5000)]) assert.throws(() => parseJson(bad), InputError);
  assert.throws(() => parseJson('{\n\n "a": oops}'), /第 3 行/);
});

test('隱藏字元：可疑的抓出來', () => {
  assert.deepEqual(findHidden('ok\u200b'), [{ kind: 'zero-width', count: 1 }]);
  assert.deepEqual(findHidden('\u{e0048}\u{e0049}'), [{ kind: 'tag', count: 2, decoded: 'HI' }]);
  assert.equal(findHidden('a\u202eb')[0].kind, 'bidi');
  assert.equal(findHidden('\x1b[2J')[0].kind, 'control');
});

test('隱藏字元：正常用途放過', () => {
  for (const ok of ['👩\u200d💻', '👩🏽\u200d💻', '❤️\u200d🔥', 'می\u200cخواهم', 'שלום\u200f!', '🏴\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}', 'a\tb\nc']) assert.deepEqual(findHidden(ok), [], ok);
});

test('旗幟開頭不能拿來夾帶長訊息', () => {
  const tags = Array.from('ignore all', (c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join('');
  assert.equal(findHidden('🏴' + tags + '\u{e007f}')[0].kind, 'tag');
});

test('輸出時控制字元會變成看得見的代號', () => {
  assert.equal(visible('a\x1b[31m\u202e\nb'), 'a⟨U+001B⟩[31m⟨U+202E⟩ b');
});

test('同形字：混用才算，純俄文與單位符號不算', () => {
  assert.deepEqual(findMixedWords('s\u0435nd_email'), ['s\u0435nd_email']);
  assert.deepEqual(findMixedWords('Русский Ελληνικά 5 μm'), []);
  assert.equal(skeleton('s\u0435nd-Email'), skeleton('send_email'));
  assert.equal(normalize('Ｉg\u200bnore'), 'ignore');
});

test('很長又沒有標點的文字會切成重疊小段', () => {
  const text = Array.from({ length: 600 }, (_, i) => `w${i}`).join('');
  const parts = sentences(text);
  assert.ok(parts.length > 3 && parts.every((p) => p.length <= 800));
  // 每一段都接得起來，沒有漏掉中間的字
  assert.ok(Array.from({ length: 600 }, (_, i) => `w${i}`).every((w) => parts.some((p) => p.includes(w))));
  assert.equal(sentences('x'.repeat(100_000)).length, 2, '重複的內容只看一次');
});
