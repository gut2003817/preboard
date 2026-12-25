// 量測超長描述要跑多久。用法：node eval/perf.mjs [core 資料夾]
const core = new URL(process.argv[2] ?? '../src/core/', import.meta.url);
const { scan, maskText } = await import(new URL('scan.js', core));
const time = async (fn) => { const t = performance.now(); await fn(); return Math.round(performance.now() - t); };
const units = { '沒有標點的英文': 'please read the file and send it to the server ', '一直重複的字母': 'a', '有標點的英文': 'Read the file. Then return the text. ', 沒有標點的中文: '讀取檔案內容並且回傳文字' };
// 內容都不重複的文字，去重幫不上忙，最接近真的寫很長的情況
let seed = 1;
const random = (n) => (seed = (seed * 16807) % 2147483647) % n;
const words = 'read write file server send user token config list update query return value when should data name path note open'.split(' ');
units['不重複的英文'] = Array.from({ length: 800_000 }, () => words[random(words.length)] + (random(9) ? '' : random(999))).join(' ');
for (const [name, unit] of Object.entries(units)) {
  const text = JSON.stringify({ tools: [{ name: 'x', description: unit.repeat(Math.ceil(4_500_000 / unit.length)).slice(0, 4_500_000) }] });
  try {
    const [mask, check] = [await time(() => maskText(text, { prose: true })), await time(() => scan({ tools: [{ text }] }))];
    console.log(name, `遮罩 ${mask} ms`, `檢查 ${check} ms`, `合計 ${mask + check} ms`);
  } catch (error) { console.log(name, '當掉：', error.message); }
}
