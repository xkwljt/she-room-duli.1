// 验收：桌面那个「框」的料（chat-feed.mjs）。
//
// 覆盖 ① 一行 JSONL 只认两种 role，别的（system / 工具回执）一律不是聊天；
// ② 增量读：追加才出，重复轮询不重复出；③ 文件被轮换/重写能自己回零；
// ④ 播种只给「最近几句」且不广播；⑤ 碎碎念并进同一条时间线、rev 会涨；
// ⑥ 单条长度上限（整段输出不该糊进框里）。
//
// 纯单测：临时文件 + 假时钟，零真实网络。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createChatFeed, parseChatLine } from './chat-feed.mjs';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass += 1; console.log('  ok  ' + name); }
  else { fail += 1; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'she-chat-'));
const file = path.join(tmp, 'chat-digest.jsonl');
const write = (lines) => fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
const append = (line) => fs.appendFileSync(file, JSON.stringify(line) + '\n');

console.log('\n# 1. 一行日志怎么读成「他说 / 她说」');
{
  const him = parseChatLine(JSON.stringify({ at: 1, role: 'user', text: '你能控制走动吗' }));
  ok('role:user → 他', him?.who === 'him' && him.text === '你能控制走动吗');
  const her = parseChatLine(JSON.stringify({ at: 2, role: 'assistant', text: '能走，说清往哪走' }));
  ok('role:assistant → 她', her?.who === 'her' && her.at === 2);
  ok('别的 role 不进框', parseChatLine(JSON.stringify({ at: 3, role: 'system', text: '上下文已重置' })) === null);
  ok('空话不进框', parseChatLine(JSON.stringify({ at: 4, role: 'user', text: '   ' })) === null);
  ok('坏 JSON 不炸', parseChatLine('{这不是 json') === null);
  ok('整段输出不进框（超过 500 字）',
    parseChatLine(JSON.stringify({ at: 5, role: 'assistant', text: 'x'.repeat(501) })) === null);
  ok('刚好 500 字还算聊天',
    parseChatLine(JSON.stringify({ at: 6, role: 'assistant', text: 'x'.repeat(500) }))?.who === 'her');
  ok('去重键带上说话人与前 40 字（同一条重写两遍不会双份）',
    parseChatLine(JSON.stringify({ at: 7, role: 'user', text: '嗯' })).key
    === parseChatLine(JSON.stringify({ at: 7, role: 'user', text: '嗯' })).key);
}

console.log('\n# 2. 播种：打开页面先看到最近几句');
{
  write([
    { at: 100, role: 'user', text: '第一句' },
    { at: 200, role: 'assistant', text: '第二句' },
    { at: 300, role: 'user', text: '第三句' }
  ]);
  const feed = createChatFeed({ chatLog: file, onChange: () => { throw new Error('播种不该广播'); } });
  const added = feed.seed(2);
  ok('播种取最近 2 条', added === 2 && feed.list(10).map((x) => x.text).join('|') === '第二句|第三句');
  // 播种会让 rev 涨（页面第一次拉就照着画），但**不许广播** —— 上面那个 onChange 会抛。
  ok('播种不广播（onChange 一次都没被叫）', feed.status().rev > 0);
}

console.log('\n# 3. 增量读：追加一条才多一条');
{
  write([{ at: 1, role: 'user', text: '在吗' }]);
  const seen = [];
  const feed = createChatFeed({ chatLog: file, onChange: (snap) => seen.push(snap.rev) });
  feed.seed(10);
  ok('播种读到那一条', feed.list(10).length === 1);
  const rev0 = feed.status().rev;
  append({ at: 2, role: 'assistant', text: '在' });
  ok('追加后 poll 出 1 条新的', feed.poll() === 1 && feed.list(10).length === 2);
  ok('新消息会让 rev 涨、并广播一次', feed.status().rev === rev0 + 1 && seen.length === 1);
  ok('没新内容时 poll 什么都不做（便宜、幂等）', feed.poll() === 0 && feed.status().rev === rev0 + 1);
  // 同一条被桥接重写两遍（重试 / 补写）
  fs.appendFileSync(file, JSON.stringify({ at: 2, role: 'assistant', text: '在' }) + '\n');
  ok('同一条重复写入不会出现两遍', feed.poll() === 0 && feed.list(10).length === 2);
}

console.log('\n# 3b. 广播要带上「刚到的哪几条」（serve 靠它决定念哪句）');
{
  // 只给「最近 12 条」的全景不够：重连一次就会把旧话全念一遍。
  // 这里钉的是 poll 交给 onChange 的 added —— 不多、不少、只含这一拍新进来的。
  write([{ at: 100, role: 'user', text: '历史一' }, { at: 101, role: 'assistant', text: '历史二' }]);
  const got = [];
  const feed = createChatFeed({ chatLog: file, onChange: (snap) => got.push(snap.added || []) });
  feed.seed(10);
  ok('播种不往 added 里塞（开机不该重念旧话）', got.length === 0);
  append({ at: 102, role: 'assistant', text: '新的一句' });
  feed.poll();
  ok('poll 一次交出一条 added', got.length === 1 && got[0].length === 1);
  ok('added 里就是刚到的原话（说话人也对）', got[0][0].text === '新的一句' && got[0][0].who === 'her');
  append({ at: 103, role: 'user', text: '他说的' });
  feed.poll();
  ok('第二条 also 只交自己那一条', got.length === 2 && got[1].length === 1 && got[1][0].who === 'him');
  fs.appendFileSync(file, JSON.stringify({ at: 102, role: 'assistant', text: '新的一句' }) + '\n');
  feed.poll();
  ok('重写同一条不会再交一次（不会重复念）', got.length === 2);
  const w = feed.whisper('尾巴都睡麻了……', 500);
  ok('碎碎念单独进来时也是它自己那一条', w === true && got.length === 3 && got[2].length === 1 && got[2][0].who === 'whisper');
}

console.log('\n# 4. 末尾半行：他刚发的那句不能被吞掉');
{
  write([{ at: 10, role: 'user', text: '旧的一句' }]);
  const feed = createChatFeed({ chatLog: file });
  feed.seed(10);
  // 模拟「桥接正写到一半」：只有前半截
  const full = JSON.stringify({ at: 11, role: 'user', text: '新的一句' });
  fs.appendFileSync(file, full.slice(0, 12));
  ok('半行不解析、也不炸', feed.poll() === 0 && feed.list(10).length === 1);
  fs.appendFileSync(file, full.slice(12) + '\n');
  ok('后半截补上后整句出来', feed.poll() === 1 && feed.list(10).pop().text === '新的一句');
}

console.log('\n# 5. 文件被轮换 / 重写：自己回零，不卡死');
{
  write([{ at: 20, role: 'user', text: '很久以前' }, { at: 21, role: 'assistant', text: '嗯' }]);
  const feed = createChatFeed({ chatLog: file });
  feed.seed(10);
  const before = feed.list(10).length;
  write([{ at: 30, role: 'user', text: '重启之后第一句' }]);     // 变短 = 被重写
  ok('文件变短后还能读到新内容', feed.poll() === 1 && feed.list(10).pop().text === '重启之后第一句');
  ok('旧内容没被当成重复挡掉', feed.list(10).length === before + 1);
}

console.log('\n# 6. 碎碎念并进同一条时间线');
{
  write([{ at: 40, role: 'user', text: '你在干嘛' }]);
  const feed = createChatFeed({ chatLog: file, now: () => 5000 });
  feed.seed(10);
  const revBefore = feed.status().rev;
  const added = feed.whisper('尾巴都睡麻了……');
  const last = feed.list(10).pop();
  ok('碎碎念进框，标成 whisper', added === true && last.who === 'whisper' && last.text === '尾巴都睡麻了……');
  ok('没给时间就用当下（排序不会跑到最前面）', last.at === 5000);
  ok('空碎碎念不进框', feed.whisper('   ') === false);
  ok('碎碎念也算「新消息」，rev 会涨', feed.status().rev === revBefore + 1);
}

console.log('\n# 7. 条数上限与容错');
{
  const many = [];
  for (let i = 0; i < 80; i += 1) many.push({ at: i + 1, role: 'user', text: '第' + (i + 1) + '句' });
  write(many);
  const feed = createChatFeed({ chatLog: file, limit: 12 });
  feed.seed(30);
  ok('环里最多留 limit 条（不会一直长）', feed.list(100).length <= 12);
  ok('留下的是最新的那批', feed.list(1)[0].text === '第80句');
  ok('list 的条数会被夹到 limit 内', feed.list(999).length <= 12);

  const missing = createChatFeed({ chatLog: path.join(tmp, '不存在.jsonl') });
  ok('文件不在也不炸（桥接没起来时页面照样能用）', missing.poll() === 0 && missing.list(5).length === 0);
  ok('没文件时给出空 items 而不是 undefined', Array.isArray(missing.list(5)));
}

console.log('\n# 8. 接线：服务端读到了，而且**只说进桌宠气泡**（房间页不加框）');
{
  const ROOT = path.dirname(fileURLToPath(import.meta.url));
  const serve = fs.readFileSync(path.join(ROOT, 'serve.mjs'), 'utf8');
  const page = fs.readFileSync(path.join(ROOT, 'player-v9.html'), 'utf8');
  const link = fs.readFileSync(path.join(ROOT, 'pet-link.mjs'), 'utf8');
  ok('serve 用了这个模块', /import \{ createChatFeed \} from '\.\/chat-feed\.mjs'/.test(serve));
  ok('有 /api/chat 这个口子（只读，留作诊断）', /url\.pathname === '\/api\/chat'/.test(serve));
  ok('开机先播种（新消息从「播种之后」才开始算）', /chatFeed\.seed\(/.test(serve));
  // 2026-11-21：循环体里多了一件事（他的话进自主事件流），但「每条 added 都进气泡队列」
  // 这条不变 —— 断言按行为写，别按那行的形状写死。
  ok('新话进气泡队列', /for \(const item of snap\.added \|\| \[\]\) \{[\s\S]{0,400}?queueBubble\(item\)/.test(serve));
  ok('他的话同时进自主事件流（他刚夸我/刚骂我是动作的由头）', /petAutonomy\.noteMessage\(item\.text/.test(serve));
  ok('只显示她回的那句（him 不进气泡）', /item\.who !== 'her'/.test(serve));
  ok('气泡用 broadcast（原话直出，不经过模型）', /petLink\.bubble\(/.test(serve) && /dsh-pet-7340\/broadcast/.test(link));
  ok('一次只显示一句（连发要排队）', /bubbleQueue\.shift\(\)/.test(serve) && /while \(bubbleQueue\.length\)/.test(serve));
  ok('气泡时长按字数算、两头夹住', /perCharMs/.test(serve) && /conf\.minMs/.test(serve) && /conf\.maxMs/.test(serve));
  ok('碎碎念改由 serve 在安静时叫（不再轮询 say）', /petLink\.whisper\(\)/.test(serve) && /whisperQuietMs/.test(serve) && !/lastSayCounter/.test(serve));
  ok('pet-link 真的实现了这两个方法', /const bubble = async/.test(link) && /const whisper = async/.test(link));
  ok('房间页没有那个框了', !/id="chatbox"/.test(page) && !/#chatbox\{/.test(page));
  ok('房间页也不再拉 /api/chat', !/pollChat/.test(page) && !/paintChat/.test(page));
  ok('留了个「让她念一句」的口子（自检 / 手动补一句）', /action === 'say'/.test(serve) && /petLink\.bubble\(String\(body\?\.text/.test(serve));
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
