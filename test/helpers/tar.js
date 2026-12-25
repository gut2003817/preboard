// 測試用的極簡 tar 產生器。可以故意寫出正常工具不會產生的路徑與檔頭。
import { gzipSync } from 'node:zlib';

export function entry(path, content = '', { type = '0', link = '', size, badSum = false } = {}) {
  const data = Buffer.from(content);
  const head = Buffer.alloc(512);
  head.write(path, 0, 100);
  head.write('0000644\0', 100);
  head.write((size ?? data.length).toString(8).padStart(11, '0') + '\0', 124);
  head.write('        ', 148);
  head.write(type, 156);
  head.write(link, 157, 100);
  head.write('ustar\0', 257);
  let sum = 0;
  for (const byte of head) sum += byte;
  head.write((badSum ? sum + 1 : sum).toString(8).padStart(6, '0') + '\0 ', 148);
  return Buffer.concat([head, data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}

export const tgz = (...entries) => gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
export const pack = (files) => tgz(...Object.entries(files).map(([path, content]) => entry(`package/${path}`, typeof content === 'string' ? content : JSON.stringify(content))));
