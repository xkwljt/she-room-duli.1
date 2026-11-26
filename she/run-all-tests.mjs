// P5：一个能复制粘贴的全套回归入口。
// 以前「全量 15 个脚本 1442 项」只写在方案里，没有可执行的命令；副本的 package.json
// 里那条 npm test 还停在 v8 的 6 个脚本，跑不到第二版。
// 这里只扫 test-*.mjs：verify-p1.mjs 会把真机留在调试态（方案 §23 记过），
// verify-timeline.mjs 引用的 baseline/engine.mjs 早就没了，两个都不进全套。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const files = fs.readdirSync(ROOT).filter(f => /^test-.*\.mjs$/.test(f)).sort();
let total = 0;
let failed = 0;
let badScripts = 0;
const started = Date.now();

function countFrom(output, re) {
  const hits = [...output.matchAll(re)].map(m => Number(m[1] ?? m[2] ?? m[3]));
  return hits.length ? hits[hits.length - 1] : 0;
}

console.log(`全套回归：${files.length} 个脚本（${ROOT}）\n`);
for (const [i, file] of files.entries()) {
  const r = spawnSync(process.execPath, [path.join(ROOT, file)], {
    cwd: ROOT, encoding: 'utf8', timeout: 120_000
  });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  const passed = countFrom(out, /(?:(\d+)\s*通过)|(?:(\d+)\s*passed)|(?:pass\s+(\d+))/g);
  const fails = countFrom(out, /(?:(\d+)\s*失败)|(?:fail\s+(\d+))|(?:(\d+)\s*failed)/g);
  total += passed;
  failed += fails;
  const ok = r.status === 0 && fails === 0 && !r.error;
  if (!ok) badScripts += 1;
  console.log(
    `${String(i + 1).padStart(2)}/${files.length}  ${file.padEnd(30)} ` +
    `${String(passed).padStart(4)} 项  ${fails} 失败  ${ok ? 'OK' : '✗'}` +
    (r.error ? `  ${r.error.message}` : '')
  );
  if (!ok && out.trim()) console.log(out.trim().split('\n').slice(-6).map(l => '      ' + l).join('\n'));
}
console.log(`\n合计 ${total} 项 / ${failed} 失败 / ${badScripts} 个脚本不通过 · ${((Date.now() - started) / 1000).toFixed(1)}s`);
process.exit(badScripts || failed ? 1 : 0);
