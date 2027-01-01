// 命令列的入口：套件名@版本、本機資料夾或 .tgz 都能檢查。

import { makePass } from './pass.js';
import { openSource } from './source.js';

export const inspect = async (target, options) => makePass(await openSource(target, options));
