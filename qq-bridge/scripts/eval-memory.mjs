#!/usr/bin/env node
/**
 * 记忆检索评估集：把「她问一件事，能不能翻出来」变成数字。
 *
 *   node scripts/eval-memory.mjs                 # 用 state/memory.json + state/memory-eval.jsonl
 *   node scripts/eval-memory.mjs --verbose       # 每条都打印命中的记忆
 *
 * 评估集一行一条：{"query": "她可能怎么问", "expect": ["记忆正文里的片段"], "note": "为什么出这条"}
 * - expect 非空：只要 top-k 里有一条正文包含任一片段就算命中（用片段而不是 id，因为 id 会变）。
 * - expect 为空：负例，要求**一条都召不回**，用作召回门槛的守门人。
 *
 * 只读：不写任何 state 文件，不改 memory.json。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { searchMemories, normalizeMemoryState, scoreMemory } from '../src/growth.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

function argValue(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const memoryFile = path.resolve(ROOT, argValue('--memory', 'state/memory.json'));
const evalFile = path.resolve(ROOT, argValue('--eval', 'state/memory-eval.jsonl'));
const K = Math.max(1, Math.min(10, Number(argValue('--k', '5')) || 5));
const verbose = process.argv.includes('--verbose');

function readJsonl(file) {
  return fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, i) => {
      try {
        return JSON.parse(line);
      } catch (error) {
        throw new Error(`${path.basename(file)} 第 ${i + 1} 行不是合法 JSON：${error.message}`);
      }
    });
}

const memory = normalizeMemoryState(JSON.parse(fs.readFileSync(memoryFile, 'utf8')));
const cases = readJsonl(evalFile);
if (!cases.length) {
  console.error('评估集是空的');
  process.exit(2);
}

const matching = (item, fragments) => fragments.some((f) => String(item.text).includes(String(f)));

let positive = 0;
let negative = 0;
let passAt = { 1: 0, 3: 0, 5: 0 };
let mrrSum = 0;
let negativePass = 0;
let totalMs = 0;
const failures = [];

for (const c of cases) {
  const expect = Array.isArray(c.expect) ? c.expect.filter(Boolean) : [];
  const t0 = process.hrtime.bigint();
  const hits = searchMemories(memory.items, c.query, { limit: K });
  const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
  totalMs += elapsedMs;

  if (!expect.length) {
    negative += 1;
    const ok = hits.length === 0;
    if (ok) negativePass += 1;
    else failures.push({ query: c.query, note: c.note, why: `负例却召回 ${hits.length} 条：${hits[0]?.text?.slice(0, 24)}…` });
    if (verbose) console.log(`[负例]${ok ? '✓' : '✗'} ${c.query} -> ${hits.length} 条 (${elapsedMs.toFixed(1)}ms)`);
    continue;
  }

  positive += 1;
  const rank = hits.findIndex((it) => matching(it, expect)) + 1;
  if (rank === 1) passAt[1] += 1;
  if (rank >= 1 && rank <= 3) passAt[3] += 1;
  if (rank >= 1 && rank <= 5) passAt[5] += 1;
  if (rank >= 1) mrrSum += 1 / rank;
  if (!rank) {
    failures.push({ query: c.query, note: c.note, why: `top${K} 里没有期望片段（${expect.join(' / ')}）；首条是：${hits[0]?.text?.slice(0, 30) ?? '空'}` });
  }
  if (verbose) {
    console.log(`[${rank ? '命中@' + rank : '未命中'}] ${c.query} -> ${hits.length} 条 (${elapsedMs.toFixed(1)}ms)`);
    for (const it of hits) console.log(`    ${String(it.kind).padEnd(6)} ${it.text.slice(0, 60)}`);
  }
}

const pct = (n, d) => (d ? `${((n / d) * 100).toFixed(0)}%` : '—');
const recallAt = (k) => {
  const within = cases.filter((c) => (c.expect || []).length).length ? passAt[k] : 0;
  return pct(within, positive);
};

console.log(`记忆 ${memory.items.length} 条；评估 ${cases.length} 条（正例 ${positive} / 负例 ${negative}）`);
console.log(`recall@1 ${recallAt(1)} · recall@3 ${recallAt(3)} · recall@5 ${recallAt(5)} · MRR ${positive ? (mrrSum / positive).toFixed(3) : '—'}`);
console.log(`负例通过 ${negativePass}/${negative}（负例要求一条都召不回）· 平均 ${(totalMs / cases.length).toFixed(1)}ms/次`);
if (failures.length) {
  console.log(`\n失败 ${failures.length} 条：`);
  for (const f of failures) console.log(`- 「${f.query}」 ${f.why}${f.note ? `（${f.note}）` : ''}`);
}
// 只读观察：库里分数最高的几条，方便判断负例为什么召不回 / 召回为什么过头。
if (verbose) {
  console.log('\n当前记忆按分数：');
  for (const it of [...memory.items].sort((a, b) => scoreMemory(b) - scoreMemory(a))) {
    console.log(`  ${scoreMemory(it).toFixed(2)} ${it.kind} ${it.text.slice(0, 40)}`);
  }
}

process.exit(failures.length ? 1 : 0);
