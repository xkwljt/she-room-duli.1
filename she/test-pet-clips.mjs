// 「她会哪些动作 / 这句口令指哪条素材」的测试。
//
// 背景（2026-11-21，她自己试出来的两个卡点）：
//   · 「说『打个哈欠』它只回一句在桌宠上待着，没动作」——动作在，口令不在；
//   · 「我这边看不见清单，只能一个个试」——106 条素材没有一处说得清。
//
// 这一套不联网、不碰桌宠，只验三件事：
//   1. 106 条素材每一条都至少有一句话能点播它（否则那条就是「她能演但说不出」）；
//   2. 手写别名一个都不许指向不存在的素材（写错了只会静默失效，最难查）；
//   3. 清单一定在 500 字以内（桥接 V2 单行硬限，超一个字整行被丢）。

import { loadClipIndex, matchClip, searchClips, catalogText, listText, roomCatalogText, SPOKEN_ALIASES } from './pet-clips.mjs';

let pass = 0;
let fail = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { pass += 1; console.log('  ✓ ' + name); }
  else { fail += 1; console.log('  ✗ ' + name + (detail ? '  → ' + detail : '')); }
};

const norm = (s) => String(s || '').replace(/[\s，。！？、,.!?~～"'“”‘’()（）:：;；/\\|\n\r]+/g, '').toLowerCase();
const idx = loadClipIndex();

console.log('\n# 1. 索引覆盖');
{
  ok('素材 106 条全在索引里', idx.entries.length === 106, String(idx.entries.length));
  ok('口语词条 > 200（素材名 + 去前缀 + 手写别名）', idx.spoken.length > 200, String(idx.spoken.length));
  ok('byClip 一素材一条', idx.byClip.size === idx.entries.length, `${idx.byClip.size}/${idx.entries.length}`);

  // 最要紧的一条：素材全名本身必须是口令。不然「她说不出口」这件事会再回来。
  const missing = idx.entries.filter((a) => matchClip(idx, norm(a.clip))?.clip !== a.clip);
  ok('每条素材的全名都能点播自己', missing.length === 0, missing.map((a) => a.clip).join(' / '));

  // 常用口语必须落对素材。
  const must = [
    ['打个哈欠', '哈欠连天'],
    ['打哈欠', '哈欠连天'],
    ['照镜子', '照镜子'],
    ['刷牙', '晨间刷牙'],
    ['骑木马', '骑木马'],
    ['荡秋千', '荡秋千'],
    ['大闸蟹', '吃大闸蟹'],
    ['火锅', '涮火锅'],
    ['堆雪人', '堆雪人'],
    ['圣诞树', '装点圣诞树'],
    ['数钱', '余额-数金皱眉'],
    ['敲桌子', '原地敲击桌面互动']
  ];
  const bad = must.filter(([said, want]) => matchClip(idx, norm(said))?.clip !== want);
  ok(must.length + ' 个常见说法都指到对的那条素材', bad.length === 0,
    bad.map(([s]) => s + '→' + (matchClip(idx, norm(s))?.clip || '没认出来')).join(' / '));
}

console.log('\n# 2. 手写别名不许写错');
{
  const names = new Set(idx.entries.map((a) => a.clip));
  const broken = Object.entries(SPOKEN_ALIASES).filter(([, clip]) => !names.has(clip));
  ok('每个别名都指向真实素材', broken.length === 0, broken.map(([w, c]) => `${w}→${c}`).join(' / '));
  // 别名不许互相打架：同一个词只能有一个指向（后加的不覆盖前面）。
  const wordMap = new Map();
  for (const s of idx.spoken) if (!wordMap.has(s.word)) wordMap.set(s.word, new Set());
  for (const s of idx.spoken) wordMap.get(s.word).add(s.clip);
  const clash = [...wordMap.entries()].filter(([, set]) => set.size > 1).map(([w]) => w);
  ok('同一个词不会指到两条素材', clash.length === 0, clash.join(' / '));
}

console.log('\n# 3. 清单（500 字硬限）');
{
  const text = catalogText(idx);
  ok('分组清单不超过 480 字', text.length <= 480, String(text.length));
  ok('开头说清总数 106', /106/.test(text));
  ok('分到了十个左右的组', (text.match(/·/g) || []).length >= 8, String((text.match(/·/g) || []).length));
  ok('告诉她可以按类细问', /都有哪些/.test(text));

  const eat = listText(searchClips(idx, '吃', { limit: 30 }), { title: '「吃」这一类' });
  ok('「吃」这一类有内容', /吃/.test(eat) && eat.length > 20);
  ok('「吃」这一类也不超 480 字', eat.length <= 480, String(eat.length));

  const snow = searchClips(idx, '雪');
  ok('搜「雪」能搜到雪人', snow.some((a) => /雪人/.test(a.clip)), snow.map((a) => a.clip).join(','));
  ok('搜索不认的词给空数组（不编）', searchClips(idx, 'qqqzzz').length === 0);
}

console.log('\n# 4. 屋里那一版清单（两套身体不许再混）');
{
  const fs = await import('node:fs');
  const model = JSON.parse(fs.readFileSync('./model-v9.json', 'utf8'));
  const caps = model.capabilities.items.map((i) => i.name + '（' + i.what + '）');
  const room = roomCatalogText({ caps, total: idx.entries.length });
  ok('屋里那版不按桌面分组列小动作（没有「· 组名」那种清单）', !/·\s/.test(room));
  ok('屋里那版说清「桌面上才有这些小动作」', /桌宠上/.test(room) && /106/.test(room));
  ok('屋里那版列的是真住处（书桌 / 窗边 / 画板）', /书桌/.test(room) && /窗边/.test(room) && /画板/.test(room));
  ok('给出出门的办法（一句「出门」）', /出门/.test(room));
  ok('带类目提问时先说「屋里演不了」', /屋里这具身体演不了/.test(roomCatalogText({ caps, total: 106, topic: '吃' })));
  ok('没传能力清单也不编（给一句实话）', /读不出来/.test(roomCatalogText({ caps: [], total: 106 })));
  ok('长度仍受 500 字硬限约束', room.length <= 480, String(room.length));
}

console.log('\n# 5. 空输入不炸');
{
  ok('空字符串 → null', matchClip(idx, '') === null);
  ok('null 索引不炸', matchClip(null, '打个哈欠') === null);
  ok('空清单文本给一句实话', catalogText(null).length > 0);
  ok('空列表文本给一句实话', listText([]).length > 0);
}

console.log(`\n${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
