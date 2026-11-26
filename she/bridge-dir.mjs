// 给 she/_env.bat 用的：只告诉它「这台机器上 QQ 桥接在哪」，别的什么都不做。
// （放在单独的文件里，是因为 cmd 的批处理里既写不了带括号的内联脚本，
//   for /f 执行带引号的命令行又不可靠；改成「写进临时文件 + set /p 读」最稳。）
//
// 用法：
//   node bridge-dir.mjs <输出文件>   把桥接目录写进这个文件（给 _env.bat 用）
//   node bridge-dir.mjs             直接打印出来（给人看 / 给别的脚本用）
// 解析规则在 paths.mjs 的 bridgeDir()。
import fs from 'node:fs';
import { bridgeDir } from './paths.mjs';

const out = process.argv[2];
if (out) {
  fs.writeFileSync(out, bridgeDir() + '\r\n', 'utf8');
} else {
  console.log(bridgeDir());
}
