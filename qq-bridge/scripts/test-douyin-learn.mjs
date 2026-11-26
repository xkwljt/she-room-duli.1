// 抖音学习注入（src/douyin-learn.js）的离线单测。
// 保证：完整数据能渲染成给她的提示词块、任何缺失/损坏都 fail-closed 成空串、
// 预算与条数上限真的生效、且只读不写。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  DOUYIN_LEARN_DEFAULTS,
  douyinEyesLine,
  douyinLearningBlock,
  formatDouyinLearningBlock,
  readDouyinLearning,
  resolveDouyinMemoryDir,
} from '../src/douyin-learn.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-douyin-learn-'));
let seq = 0;

function fixture({ state, reports } = {}) {
  const dir = path.join(root, 'case-' + (++seq));
  fs.mkdirSync(path.join(dir, 'persona'), { recursive: true });
  if (state !== undefined) {
    fs.writeFileSync(path.join(dir, 'persona', 'state.json'), typeof state === 'string' ? state : JSON.stringify(state));
  }
  if (reports) {
    const folder = path.join(dir, 'reports', 'videos');
    fs.mkdirSync(folder, { recursive: true });
    for (const item of reports) {
      const file = path.join(folder, item.name);
      fs.writeFileSync(file, item.body);
      const when = new Date(item.at);
      fs.utimesSync(file, when, when);
    }
  }
  return dir;
}

const STATE = {
  version: 1,
  generation: 2,
  initializedAt: '2026-10-25T00:00:00.000Z',
  observations: [
    { id: 'video:a', videoId: 'a', url: 'https://www.douyin.com/video/a', title: '一只猫把纸箱睡塌了', kind: 'video', observedAt: '2026-10-24T10:00:00.000Z' },
    { id: 'video:b', videoId: 'b', url: 'https://www.douyin.com/video/b', title: '机械键盘敲起来是什么声音', kind: 'video', observedAt: '2026-10-25T02:00:00.000Z' }
  ],
  interests: [
    { topic: '猫咪日常', key: 'k1', signal: 'like', evidence: [{}, {}] },
    { topic: '机械键盘', key: 'k2', signal: 'neutral', evidence: [{}] },
    { topic: '灾难现场', key: 'k3', signal: 'dislike', evidence: [{}] }
  ],
  userPreferences: [],
  behavior: { version: 1, viewings: [], actions: [] }
};

const REPORT_OLD = ['# 大肥鱼刷视频日报 · 2026-10-24', '', '按上海时区汇总。仅供本机查看，不包含人格正文。', '', '旧日报内容不该出现'].join('\n');
const REPORT_NEW = ['# 大肥鱼刷视频日报 · 2026-10-25', '', '按上海时区汇总共用抖音记忆中的实际作品观察和宿主确认行为。仅供本机查看，不包含人格正文、QQ、私信或联系人资料。', '', '今天共记录 2 条作品，猫咪日常占 1 条', '机械键盘相关停留 12 秒'].join('\n');

const configured = (dir, extra = {}) => ({ socialV2: { douyin: { memoryDir: dir, ...extra } } });

test('完整数据渲染成提示词块，且不掺日报标题与固定说明行', () => {
  const dir = fixture({ state: STATE, reports: [
    { name: '2026-10-24.md', body: REPORT_OLD, at: '2026-10-24T20:00:00.000Z' },
    { name: '2026-10-25.md', body: REPORT_NEW, at: '2026-10-25T20:00:00.000Z' }
  ] });
  const block = douyinLearningBlock(configured(dir));
  assert.match(block, /【你自己在抖音看过的】/);
  assert.match(block, /「猫咪日常」感兴趣（2 条作品依据）/);
  assert.match(block, /「机械键盘」待观察/);
  assert.match(block, /「灾难现场」暂不感兴趣/);
  assert.match(block, /《机械键盘敲起来是什么声音》/);
  assert.match(block, /2026-10-25 你自己刷抖音的日报（节选）：/);
  assert.ok(block.includes('猫咪日常占 1 条'));
  assert.ok(!block.includes('旧日报内容不该出现'), '只取最新一份日报');
  assert.ok(!block.includes('仅供本机查看'), '固定说明行不进提示词');
  assert.ok(!block.includes('#'), '日报标题行不进提示词');
  assert.ok(block.length <= DOUYIN_LEARN_DEFAULTS.budgetChars);
});

test('插件目录缺失 / state.json 损坏 / 版本不对 / 内容为空 => 空串', () => {
  assert.equal(douyinLearningBlock(configured(path.join(root, 'not-created'))), '');
  assert.equal(douyinLearningBlock(configured(fixture({ state: '{ 这不是 JSON' }))), '');
  assert.equal(douyinLearningBlock(configured(fixture({ state: { ...STATE, version: 2 } }))), '');
  assert.equal(douyinLearningBlock(configured(fixture({ state: { ...STATE, interests: [], observations: [] } }))), '');
  assert.equal(douyinLearningBlock(configured(fixture({}))), '');
});

test('开关能关掉，且关掉时不读盘', () => {
  const dir = fixture({ state: STATE });
  assert.equal(douyinLearningBlock(configured(dir, { enabled: false })), '');
  assert.equal(douyinLearningBlock(configured(dir, { includeInPrompt: false })), '');
  assert.notEqual(douyinLearningBlock(configured(dir)), '');
});

test('条数上限生效，且省略的部分明说条数', () => {
  const dir = fixture({ state: STATE });
  const block = douyinLearningBlock(configured(dir, { maxInterests: 1, maxObservations: 1 }));
  assert.match(block, /「猫咪日常」感兴趣/);
  assert.ok(!block.includes('「机械键盘」'), 'maxInterests=1 只留第一条兴趣');
  assert.match(block, /另外还有 2 条兴趣没放下/);
  assert.match(block, /《机械键盘敲起来是什么声音》/);
  assert.ok(!block.includes('一只猫把纸箱睡塌了'), 'maxObservations=1 只留最新一条作品');
});

test('预算收紧时整块被截断到预算内', () => {
  const dir = fixture({ state: STATE, reports: [{ name: '2026-10-25.md', body: REPORT_NEW, at: '2026-10-25T20:00:00.000Z' }] });
  const block = douyinLearningBlock(configured(dir, { budgetChars: 150 }));
  assert.ok(block.length <= 151, '实测 ' + block.length);
  assert.ok(block.endsWith('…'));
  assert.match(block, /【你自己在抖音看过的】/);
});

test('日报节选也受 maxReportChars 限制', () => {
  const dir = fixture({ state: STATE, reports: [{ name: '2026-10-25.md', body: REPORT_NEW, at: '2026-10-25T20:00:00.000Z' }] });
  const short = douyinLearningBlock(configured(dir, { maxReportChars: 8 }));
  assert.ok(!short.includes('机械键盘相关停留'), '超预算的行不整行塞进去');
  const full = douyinLearningBlock(configured(dir));
  assert.ok(full.includes('机械键盘相关停留 12 秒'));
});

test('相对路径的 memoryDir 被忽略，解析结果始终是绝对路径', () => {
  const fallback = resolveDouyinMemoryDir({});
  assert.ok(path.isAbsolute(fallback));
  assert.equal(resolveDouyinMemoryDir({ config: 'relative/memory' }), fallback);
  assert.equal(resolveDouyinMemoryDir({ config: 'C:/tmp/memory' }), path.normalize('C:/tmp/memory'));
  const fromEnv = resolveDouyinMemoryDir({ env: { DEEPSEEK_SHARED_MEMORY_DB: 'C:/x/memory/shared.sqlite' }, home: 'C:/fake-home' });
  assert.equal(fromEnv, path.normalize('C:/x/memory'));
});

test('读取器只认 version 1 的 state，并且不写任何文件', () => {
  const dir = fixture({ state: STATE, reports: [{ name: '2026-10-25.md', body: REPORT_NEW, at: '2026-10-25T20:00:00.000Z' }] });
  const before = JSON.stringify(fs.readdirSync(path.join(dir, 'persona'))) + JSON.stringify(fs.readdirSync(path.join(dir, 'reports', 'videos')));
  const learning = readDouyinLearning(dir);
  assert.equal(learning.interests.length, 3);
  assert.equal(learning.observations.length, 2);
  assert.equal(learning.report.date, '2026-10-25');
  const after = JSON.stringify(fs.readdirSync(path.join(dir, 'persona'))) + JSON.stringify(fs.readdirSync(path.join(dir, 'reports', 'videos')));
  assert.equal(after, before);
  assert.equal(formatDouyinLearningBlock(null), '');
});

test('眼睛行：只要开着就每轮重申她看得见，关掉就一个字都不留', () => {
  const on = douyinEyesLine({ socialV2: { douyin: {} } });
  assert.match(on, /^【你的眼睛】/);
  assert.match(on, /douyin_screenshot/);
  assert.match(on, /douyin_observe/);
  // 她的旧结论是「截图开关没开」，这句必须把旧结论点名，否则压不过会话历史里的复述。
  assert.match(on, /截图开关没开/);
  assert.equal(douyinEyesLine({ socialV2: { douyin: { enabled: false } } }), '');
  assert.equal(douyinEyesLine({ socialV2: { douyin: { includeInPrompt: false } } }), '');
  assert.equal(douyinEyesLine(), douyinEyesLine({ socialV2: { douyin: {} } }), '默认与显式开启一致');
  assert.ok(!on.includes('\n'), '一行就够了，别撑爆人格区');
});

