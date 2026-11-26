// 抖音学习注入的集成测试：真跑 bridge.js（VM harness）的唤醒提示词构建，
// 验证她自己刷抖音时留下的兴趣/看过的作品确实落在人格区，而不是单元测试里自己拼的字符串。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const KEY = 'private:10001';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-douyin-prompt-'));

function fixture(name = 'memory') {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'persona'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'persona', 'state.json'), JSON.stringify({
    version: 1,
    generation: 1,
    initializedAt: '2026-10-25T00:00:00.000Z',
    observations: [{ id: 'video:b', videoId: 'b', url: 'https://www.douyin.com/video/b', title: '机械键盘敲起来是什么声音', kind: 'video', observedAt: '2026-10-25T02:00:00.000Z' }],
    interests: [{ topic: '猫咪日常', key: 'k1', signal: 'like', evidence: [{}, {}] }],
    userPreferences: [],
    behavior: { version: 1, viewings: [], actions: [] }
  }));
  const folder = path.join(dir, 'reports', 'videos');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, '2026-10-25.md'), ['# 大肥鱼刷视频日报 · 2026-10-25', '', '仅供本机查看。', '', '今天记录了 1 条作品'].join('\n'));
  return dir;
}

await test('她在抖音那边学到的东西进入唤醒提示词的人格区', async () => {
  const h = await bridgeHarness({ config: { socialV2: { douyin: { memoryDir: fixture() } } } });
  try {
    const prompt = h.buildWakePromptV2(KEY, 'atMention');
    assert.match(prompt, /【你自己在抖音看过的】/);
    assert.match(prompt, /「猫咪日常」感兴趣（2 条作品依据）/);
    assert.match(prompt, /《机械键盘敲起来是什么声音》/);
    assert.match(prompt, /2026-10-25 你自己刷抖音的日报（节选）：今天记录了 1 条作品/);
    assert.match(prompt, /【你的眼睛】[\s\S]*douyin_screenshot/, '她看得见这件事要每轮说一遍');
    const at = prompt.indexOf('【你自己在抖音看过的】');
    assert.ok(prompt.indexOf('【你的眼睛】') < prompt.indexOf('【反AI味】'), '眼睛行也在人格区');
    assert.ok(at > 0 && at < prompt.indexOf('【反AI味】'), '放在反AI味之前（人格区），否则会被当成临时状态读完就忘');
    assert.ok(at < prompt.indexOf('【此刻状态】'), '不能混进此刻状态');
  } finally { await h.close(); }
});

await test('抖音侧没有数据时不留空块', async () => {
  const h = await bridgeHarness({ config: { socialV2: { douyin: { memoryDir: path.join(root, 'nothing-here') } } } });
  try {
    const prompt = h.buildWakePromptV2(KEY, 'atMention');
    assert.ok(!prompt.includes('【你自己在抖音看过的】'));
    assert.match(prompt, /【你的眼睛】/, '有没有记录，眼睛都在她身上');
    assert.match(prompt, /【此刻状态】/, '别的段落不受影响');
  } finally { await h.close(); }
});

await test('关掉开关后即使有数据也不注入', async () => {
  const h = await bridgeHarness({ config: { socialV2: { douyin: { memoryDir: fixture('memory-off'), enabled: false } } } });
  try {
    const prompt = h.buildWakePromptV2(KEY, 'atMention');
    assert.ok(!prompt.includes('【你自己在抖音看过的】'));
    assert.ok(!prompt.includes('【你的眼睛】'), '关掉抖音开关就不该再提抖音');
  } finally { await h.close(); }
});
