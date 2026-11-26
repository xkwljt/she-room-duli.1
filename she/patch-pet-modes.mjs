// 给桌宠开「26 个动作口子」+ 关掉 DeepSeek 状态对她的抢戏 —— 一条命令，可重放。
//
// 为什么需要这个脚本：桌宠（@linxin666/dsh-pet）对外只认清单里声明过的 modes，
// 而上游把数量硬编码成 8 个（lib/index.js 的 MAX_MODES）。她这份清单有 30 条轨道，
// 想要「想吃什么就吃什么、想耍赖就耍赖」，8 个位根本不够。
//
// 这个脚本做五件事，都是幂等的，跑多少次结果一样：
//   1. 把宿主编译产物里的 MAX_MODES 从 8 改成 64（只改数字，不动逻辑）。
//   2. 重写 ~/.dsh/pets/whale-girl-refined/pet.json 的 gameplay.modes，声明 26 个动作
//      （含走两步用的 walk-left / walk-right）。
//   3. 把 pet.json 的 frames2d.phases 全部压到 idle —— DeepSeek 的会话状态
//      （thinking / tool / done）不该管她的身体。
//   4. 服务端：statusBubbles='off' 时不再下发 sessions / bubble，animation 一律 idle。
//      这一条是 2026-11-19 加的：旧客户端不认识 statusBubbles，照样把她头上的
//      「正在继续干活呢，别打扰我了」显示出来，身体还跟着 running 轨道走。
//   5. 客户端：状态轮询 2s → 250ms。走两步是「走路动画 + 分步挪位置」拼的，
//      两秒才取一次位置，看起来就是瞬移。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { petJsonPath, petPluginLib } from './paths.mjs';

const DSH = path.join(os.homedir(), '.dsh');
const PET_JSON = petJsonPath();          // --pet=<id> / SHE_PET_ID / 第一个角色包，见 paths.mjs
const LIB = petPluginLib();             // dsh-pet 或 @linxin666/dsh-pet，哪个装了用哪个
const WANT_MODES = 64;

// 动作名 → 轨道。play/read 是老名字（外面可能还在用），指向 dance/phone。
// 最后两个是「走两步」用的：桌宠没有 walk 接口，只能按住 run-left / run-right
// 轨道 + 分小步改位置拼出来（见 pet-link.mjs 的 walk）。
const ACTIONS = [
  ['play', 'dance', '陪玩', '跳舞中'],
  ['read', 'phone', '看手机', '刷手机中'],
  ['eat', 'eat', '吃点东西', '在吃东西'],
  ['boba', 'boba', '喝奶茶', '喝奶茶'],
  ['wave', 'wave', '招手', '在招手'],
  ['jump', 'jump', '蹦一下', '蹦着'],
  ['spin', 'spin', '转个圈', '转圈中'],
  ['heart', 'heart', '比个心', '比心中'],
  ['love', 'love', '贴贴', '贴贴中'],
  ['shy', 'shy', '害羞', '害羞'],
  ['cry', 'cry', '难过', '难过'],
  ['angry', 'angry', '生气', '生气'],
  ['cheer', 'cheer', '加油', '在加油'],
  ['nod', 'nod', '点头', '点头'],
  ['shake', 'shake', '摇头', '摇头'],
  ['stretch', 'stretch', '伸懒腰', '伸懒腰'],
  ['sit', 'sit', '坐着发呆', '坐着'],
  ['umbrella', 'umbrella', '撑伞', '撑着伞'],
  ['pat', 'pat', '求摸摸', '被摸头'],
  ['surprise', 'surprise', '吃惊', '吃惊'],
  ['think', 'think', '想事情', '想着事'],
  ['bow', 'bow', '鞠躬', '鞠躬'],
  ['pout', 'pout', '嘟嘴', '嘟嘴'],
  ['blink', 'blink', '眨眨眼', '眨眼'],
  ['walk-left', 'run-left', '往左走', '往左走'],
  ['walk-right', 'run-right', '往右走', '往右走']
];

const check = process.argv.includes('--check');
let bad = 0;
const say = (okFlag, msg) => {
  console.log((okFlag ? '  ok  ' : '  ✗   ') + msg);
  if (!okFlag) bad += 1;
};

// ── 1. 上限 ────────────────────────────────────────────────────────────
console.log('\n[1] 宿主：MAX_MODES');
if (!fs.existsSync(LIB)) {
  say(false, `找不到 ${LIB}（宿主没装 / 路径变了）`);
} else {
  const src = fs.readFileSync(LIB, 'utf8');
  const m = /const MAX_MODES = (\d+);/.exec(src);
  if (!m) {
    say(false, '在 lib/index.js 里找不到 `const MAX_MODES = n;`，上游可能改写法了');
  } else {
    const cur = Number(m[1]);
    if (cur >= ACTIONS.length) {
      say(true, `已经是 ${cur}（够用，不动）`);
    } else if (check) {
      say(false, `现在是 ${cur}，不够放 ${ACTIONS.length} 个动作（跑一次不带 --check 的）`);
    } else {
      const bak = LIB + '.bak-patch';
      if (!fs.existsSync(bak)) fs.copyFileSync(LIB, bak);
      fs.writeFileSync(LIB, src.replace(m[0], `const MAX_MODES = ${WANT_MODES};`), 'utf8');
      say(true, `${cur} → ${WANT_MODES}（原文件备份在 lib/index.js.bak-patch）`);
    }
  }
}

// ── 2. 清单 ────────────────────────────────────────────────────────────
console.log('\n[2] 她的清单：gameplay.modes');
if (!fs.existsSync(PET_JSON)) {
  say(false, `找不到 ${PET_JSON}`);
} else {
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(PET_JSON, 'utf8'));
  } catch (e) {
    say(false, 'pet.json 不是合法 JSON：' + e.message);
    manifest = null;
  }
  if (manifest) {
    const tracks = manifest?.frames2d?.tracks || {};
    const missing = ACTIONS.filter(([, track]) => !tracks[track]).map(([, track]) => track);
    if (missing.length) {
      say(false, '清单里缺这些轨道，先补素材：' + [...new Set(missing)].join(', '));
    } else {
      const want = {};
      for (const [name, track, label, active] of ACTIONS) {
        want[name] = { state: track, label, activeLabel: active };
      }
      const before = Object.keys(manifest.gameplay?.modes || {}).length;
      const same = JSON.stringify(manifest.gameplay?.modes) === JSON.stringify(want);
      if (same) {
        say(true, `已经是这 ${ACTIONS.length} 个（不动）`);
      } else if (check) {
        say(false, `现在是 ${before} 个，应为 ${ACTIONS.length} 个`);
      } else {
        manifest.gameplay = manifest.gameplay || {};
        manifest.gameplay.modes = want;
        fs.writeFileSync(PET_JSON, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
        say(true, `${before} 个 → ${ACTIONS.length} 个 (${Object.keys(want).join(', ')})`);
      }
    }
  }
}

// ── 3. phase 表 ────────────────────────────────────────────────────────
// DeepSeek 的会话状态（thinking / tool / done…）本来是给「桌宠替他汇报工作」用的：
// 一想事情就把她切成 think 姿势、再弹一句「正在思考」。她住在这只身体里的时候
// 动作由房间那边点播（mode），这层映射就是多余的抢戏。全部指回 idle：
// phase 再怎么跳，frames2d 也只会演回 baseIdle，不会把她从动作里拽走。
console.log('\n[3] 她的清单：frames2d.phases（DeepSeek 状态不再管她的身体）');
if (!fs.existsSync(PET_JSON)) {
  say(false, `找不到 ${PET_JSON}`);
} else {
  let manifest = null;
  try {
    manifest = JSON.parse(fs.readFileSync(PET_JSON, 'utf8'));
  } catch (e) {
    say(false, 'pet.json 不是合法 JSON：' + e.message);
  }
  if (manifest) {
    const frames = manifest.frames2d || {};
    const idleTrack = frames.phases?.idle || 'idle';
    if (!frames.tracks?.[idleTrack]) {
      say(false, `phases.idle 指的轨道 ${idleTrack} 不存在，先修清单`);
    } else {
      const want = { idle: idleTrack, waiting: idleTrack, thinking: idleTrack, tool: idleTrack, review: idleTrack, done: idleTrack, failed: idleTrack };
      const same = JSON.stringify(frames.phases) === JSON.stringify(want);
      if (same) {
        say(true, `已经全部指向 ${idleTrack}（不动）`);
      } else if (check) {
        say(false, `现在 ${JSON.stringify(frames.phases)}，应全部指向 ${idleTrack}`);
      } else {
        const bak = PET_JSON + '.bak-phases';
        if (!fs.existsSync(bak)) fs.copyFileSync(PET_JSON, bak);
        frames.phases = want;
        manifest.frames2d = frames;
        fs.writeFileSync(PET_JSON, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
        say(true, `phases 全部 → ${idleTrack}（原文件备份在 pet.json.bak-phases）`);
      }
    }
  }
}

// ── 4. 服务端：关掉「DeepSeek 在干活」那套状态 ────────────────────────
// statusBubbles='off' 在**新的**客户端里才会把 sessions 藏起来，但这台机器上
// lib/client.js 还是旧的（2026-10-21），它不认识这个开关 —— 于是 DeepSeek 一想事情，
// 她头上照样冒「正在继续干活呢，别打扰我了」，身体还会跟着 running-right 走两步。
// 最稳的做法是在服务端就把这份会话状态掐掉：statusBubbles 是 off 时
// 不返回 sessions / bubble，animation 与 phase 一律按 idle 报。
// 她想演什么由房间的 mode 点播，跟 DeepSeek 的会话状态无关。
console.log('\n[4] 宿主：statusBubbles=off 时不再下发会话状态');
const QUIET_ANCHOR = 'const quietSessions = this.statusBubbles === "off";';
if (!fs.existsSync(LIB)) {
  say(false, `找不到 ${LIB}`);
} else {
  const src = fs.readFileSync(LIB, 'utf8');
  if (src.includes(QUIET_ANCHOR)) {
    say(true, '已经掐掉了（不动）');
  } else if (check) {
    say(false, '还没掐：DeepSeek 的会话状态仍会驱动她的动画 / 气泡');
  } else {
    const re = /(\n(\t+))return \{\n\t+animation: snapshot\.animation,\n\t+\.\.\.snapshot\.bubble === void 0 \? \{\} : \{ bubble: snapshot\.bubble \},\n\t+phase: snapshot\.phase,\n\t+sessionActive: snapshot\.sessionActive,\n\t+sessions,/;
    if (!re.test(src)) {
      say(false, '找不到 view() 里那段返回，上游可能改写法了');
    } else {
      const bak = LIB + '.bak-quiet';
      if (!fs.existsSync(bak)) fs.copyFileSync(LIB, bak);
      const next = src.replace(re, (_m, head, indent) => [
        head + 'const quietSessions = this.statusBubbles === "off";',
        indent + 'return {',
        indent + '\tanimation: quietSessions ? "idle" : snapshot.animation,',
        indent + '\t...(quietSessions || snapshot.bubble === void 0) ? {} : { bubble: snapshot.bubble },',
        indent + '\tphase: quietSessions ? "idle" : snapshot.phase,',
        indent + '\tsessionActive: quietSessions ? false : snapshot.sessionActive,',
        indent + '\tsessions: quietSessions ? [] : sessions,'
      ].join('\n'));
      fs.writeFileSync(LIB, next, 'utf8');
      say(true, '已掐掉（原文件备份在 lib/index.js.bak-quiet）');
    }
  }
}

// ── 5. 客户端：状态轮询 2s → 250ms ─────────────────────────────────────
// 她走两步是「按住走路动画 + 每 240ms 挪 45px」拼出来的；客户端两秒才取一次位置，
// 看起来就成了一秒多之后「啪」地闪过去。轮询压到 250ms，步子和画面才对得上。
console.log('\n[5] 客户端：轮询间隔');
const CLIENT = path.join(path.dirname(LIB), 'client.js');
const POLL_FROM = 'const POLL_MS = 2e3;';
const POLL_TO = 'const POLL_MS = 250;';
if (!fs.existsSync(CLIENT)) {
  say(false, `找不到 ${CLIENT}`);
} else {
  const src = fs.readFileSync(CLIENT, 'utf8');
  if (src.includes(POLL_TO)) {
    say(true, '已经是 250ms（不动）');
  } else if (!src.includes(POLL_FROM)) {
    say(false, '找不到 `const POLL_MS = 2e3;`，上游可能改写法了');
  } else if (check) {
    say(false, '现在还是 2000ms，走两步会看起来像瞬移');
  } else {
    const bak = CLIENT + '.bak-poll';
    if (!fs.existsSync(bak)) fs.copyFileSync(CLIENT, bak);
    fs.writeFileSync(CLIENT, src.replace(POLL_FROM, POLL_TO), 'utf8');
    say(true, '2000ms → 250ms（原文件备份在 lib/client.js.bak-poll）');
  }
}

console.log(bad ? `\n有 ${bad} 项没通过` : '\n都好了。重启 DeepSeek Harness 让清单生效（没有热更）。');
process.exit(bad ? 1 : 0);