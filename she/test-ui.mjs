// 页面 UI 静态契约：锁住 v0.6 重排的根因与不变量。
// 背景：旧版 #stage 没有独立堆叠上下文，脚本给 video 设的 z-index:2
// 会跑到根层，把 #hud / #mind 全部压在画面下面（功能点不到、处境文字被挤成一条）。
// 这里不跑浏览器，只做 HTML/CSS 文本断言，防止以后改 CSS 时悄悄退回老问题。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.join(ROOT, 'player-v9.html'), 'utf8');
const script = (html.match(/<script type="module">([\s\S]*?)<\/script>/) || [])[1] || '';

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) pass += 1; else { fail += 1; console.log('  FAIL ' + name); } };
const css = (selector) => {
  const hit = html.match(new RegExp(selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\{([^}]*)\\}'));
  return hit ? hit[1] : '';
};

console.log('# 1. 堆叠上下文：画面绝不能盖住控制台');
const stage = css('#stage');
const ui = css('#ui');
ok('#stage 建立独立堆叠上下文 isolation:isolate', /isolation:isolate/.test(stage));
ok('#stage 有 z-index 且为 0', /z-index:0/.test(stage));
ok('#ui 用 grid 分区（不是互相叠的绝对定位）', /display:grid/.test(ui));
ok('#ui 层级高于 #stage', /z-index:20/.test(ui));
ok('#ui 默认不吃鼠标事件', /pointer-events:none/.test(ui));
ok('卡片自己恢复鼠标事件', /\.card\{[^}]*pointer-events:auto/.test(html));
ok('#freeze 画布留在 #stage 内', /id="freeze"/.test(html) && /#freeze\{[^}]*z-index:9/.test(html));
// 环境微光：夜里没开灯那半边不该全黑，但也不能盖住冻结帧（每次切段会闪一下亮度）。
const model = JSON.parse(fs.readFileSync(path.join(ROOT, 'model-v9.json'), 'utf8'));
ok('环境微光在 #freeze 之上、#ui 之下', /#stage::after\{[^}]*z-index:10/.test(html));
ok('环境微光用 screen 叠加，只提亮不发灰', /#stage::after\{[^}]*mix-blend-mode:screen/.test(html));
ok('强度由 --ambient 控制且写漏有默认值',
  /#stage::after\{[^}]*opacity:var\(--ambient,1\)/.test(html) && /room\?\.ambientLight/.test(script));
ok('配置里带环境微光强度', Number.isFinite(model.room?.ambientLight));
// 2026-11-21 二改：微光不再当主光源（.26 那档会让整幅画蒙蓝灰、看着掉饱和度），
// 提亮交给视频层的 brightness/saturate。这里锁两件事：微光还在（暗处不是纯黑），
// 而且「画面自己补饱和」这条滤镜在。
ok('环境微光仍在（暗处不死黑）', /rgba\(150,182,220,\.15\)/.test(html));
ok('视频层补回饱和与对比（灰蒙蒙的根因）',
  /#stage video#va,#stage video#vb\{filter:brightness\(1\.06\) saturate\(1\.22\) contrast\(1\.05\)\}/.test(html));
ok('冻帧吃同一份滤镜，换段不闪色差', /#freeze\{[^}]*saturate\(1\.22\)/.test(html));

console.log('# 2. 分区不重叠：中央留给画面');
ok('grid 三行：顶栏 / 中间 / 控制台', /grid-template-rows:auto minmax\(0,1fr\) auto/.test(ui));
ok('顶栏跨两列', /#topbar\{[^}]*grid-column:1\/-1/.test(html));
ok('处境面板固定在第二列', /#mind\{[^}]*grid-column:2/.test(html));
ok('控制台独占最后一行', /#hud\{[^}]*grid-row:3/.test(html));
// 2026-11-21：旁白字幕层撤掉了（第三视角解说既穿帮又和「房间全貌」打架）。
// 断言改成「它确实不在场」——别再有人手滑把它打开。
ok('旁白层已撤（display:none），不再往画面上飘字', /#aware\{display:none\}/.test(html));
ok('画面里没有隐藏的旁白容器挡住交互', !/#aware\{[^}]*pointer-events:auto/.test(html));
ok('处境面板可滚动', /#mind-body\{[^}]*overflow:auto/.test(html));

console.log('# 3. 功能不丢：脚本引用的 id 全在，按钮全在');
const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));
const refs = new Set([...script.matchAll(/\$\('([^']+)'\)/g)].map(m => m[1]));
ok('没有重复 id', [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1])
  .filter((v, i, a) => a.indexOf(v) !== i).length === 0);
ok('所有 $() 引用都能找到元素', [...refs].every(id => ids.has(id)));
for (const id of ['seg-bridge', 'seg-qq', 'seg-dsh']) ok('动态段位 ' + id, ids.has(id));
for (const id of ['va', 'vb', 'freeze', 'state', 'clip', 'spot', 'task', 'time', 'event',
                  'presence', 'linkreason', 'cmd', 'send', 'toggle-link',
                  'mind-text', 'mind-state', 'mind-gate', 'mind-fold', 'heard', 'error', 'aware']) {
  ok('保留 ' + id, ids.has(id));
}
ok('7 个动作按钮', (html.match(/data-action=/g) || []).length === 7);
ok('4 个链路按钮', (html.match(/data-link=/g) || []).length === 4);
ok('看电脑双分支都在', /data-via="happy"/.test(html) && /data-via="reluctant"/.test(html));

console.log('# 4. 两个开关都能收得回（不能藏完就没法展开）');
ok('沉浸按钮存在', ids.has('btn-immersive'));
ok('H 键切沉浸而不是只藏 HUD', /toggleImmersive/.test(script) && !/\$\('hud'\)\.classList\.toggle\('hide'\)/.test(script));
ok('沉浸时按钮仍在且可恢复', /body\.immersive #btn-immersive\{[^}]*position:fixed/.test(html)
  && /body\.immersive #btn-immersive:hover/.test(html));
ok('沉浸只隐藏 #ui 的直接子元素（不含顶栏里的按钮）', /:not\(#topbar\)/.test(html));
ok('折叠按钮在 #line 里', (html.match(/<div class="hud-bar" id="line">([\s\S]*?)<\/div>/) || [])[1]?.includes('btn-collapse') === true);
ok('compact 不隐藏 #line（否则按钮消失）', !/#hud\.compact #line/.test(html));
ok('compact 隐藏动作区与输入行', /#hud\.compact \.hud-actions,#hud\.compact #cmdrow/.test(html));

console.log('# 5. 处境文本逐字可见');
ok('按【标签】拆行渲染', /renderMind/.test(script) && /\^【\(\[\^】\]\+\)】/.test(script));
ok('原文存进 data-raw', /dataset\.raw/.test(script));
ok('标签带【】与注入一致', /'【' \+ matched\[1\] \+ '】'/.test(script));
ok('页面不替她写台词', !/mind-text.*innerHTML/.test(script));

console.log('# 6. 2026-11-21 精简：观测窗口默认不在场 / 画卡片能收 / 背景不放大');
// 用户原话：「把观测窗口给去掉，然后这个画画它一直挂在演示页上面，也收不起来」
// 「背景放大了一部分，画面感觉不太美观」—— 三条都锁住，别过两天又悄悄长回来。
ok('右栏默认 0 宽（画面先占满）', /--sidebar:0px/.test(html));
ok('#mind 默认 display:none', /#mind\{[^}]*display:none/.test(html));
ok('要读处境时才展开（body.mind-on 把宽度还回去）',
  /body\.mind-on\{[^}]*--sidebar:var\(--mindw\)/.test(html) && /body\.mind-on #mind\{[^}]*display:flex/.test(html));
ok('默认不留列间距（否则 0 宽也空一条 14px）', /column-gap:var\(--colgap\)/.test(ui) && /--colgap:0px/.test(html));
ok('顶栏有「处境」按钮且能找回', ids.has('btn-mind') && /toggleMind/.test(script));
ok('M 键也能切', /key === 'm'\) toggleMind\(\)/.test(script));
ok('顶栏副标题不再写「意识观测」', !/第二版 · 意识观测/.test(html));
ok('画卡片有收起按钮', ids.has('aw-fold') && /aw-fold'\)\.addEventListener/.test(script));
ok('画卡片有 mini 态（缩成缩略图，不是删掉）', /#artwork\.mini\{[^}]*width:54px/.test(html));
ok('新画先展开 15 秒再自己缩', /peekArtwork/.test(script) && /15000/.test(script));
ok('缩略图点一下能再展开', /aw-img'\)\.addEventListener\('click'/.test(script));
ok('背景底片与角色层同框（都 contain，不再 cover 放大裁切）',
  /el\.style\.objectFit = 'contain'/.test(script) && model.room?.background?.fit === 'contain');
ok('黑边用同素材放大模糊补（bgblur 在，且是 cover）',
  ids.has('bgblur') && /#stage video#bgblur\{[^}]*object-fit:cover/.test(html) && /#stage video#bgblur\{[^}]*blur\(/.test(html));
ok('她出门时模糊延展不跟着被撤（否则黑边露黑）',
  /body\.gone #stage video:not\(#bgroom\):not\(#bgblur\)/.test(html));
// 2026-11-21：渐隐从 .90/.55 → .74/.40 → .60/.32 一路调淡。压到纯黑的话，
// 竖窗口上下两片死黑反而像播放器没铺满；现在让模糊的房间透出来当画幅延展。
// 只锁「有这层渐隐、且没压死」，数值别再写死，否则每次调光都要改测试。
ok('延展层上下渐隐压暗（不然竖窗口里糊成两片亮的）',
  /#stage::before\{[^}]*linear-gradient\(180deg/.test(html) &&
  /#stage::before\{[^}]*rgba\(5,10,18,\.60\)/.test(html) &&
  !/#stage::before\{[^}]*rgba\(5,10,18,\.9\d\)/.test(html));

// 2026-11-21：用户连着两次说「每次换到另一个循环，画面总会放大缩小一次」。
// 根因是 cutaways.look 的 push 推近（原 scale 1.055）叠在换段上 —— 换段本身
// 画面就在变，再推一下就像播放器自己在缩放。现在推近归零，且换段中一律不推。
// 断言只锁「不再明显推近」和「换段时跳过」，以后想恢复一点呼吸感把 scale 调回
// 1.02 也照样通过（阈值是 1.02 以下）。
ok('「注意到你」不再做明显画面推近（scale ≤ 1.02）',
  Number(model.cutaways?.look?.scale) <= 1.02);
ok('换段中一律不推（busy/pending 时跳过 push）',
  /const shifting = Boolean\(engine\?\.busy \|\| engine\?\.pendingAction \|\| engine\?\.pendingPhone\)/.test(script) &&
  /if \(!shifting && Number\.isFinite\(zoom\) && zoom > 1\.001\)/.test(script));
ok('cut 按时结束（不推也不许把引擎卡住）',
  /cutWatchdog = setTimeout\(endCut, conf\.ms \|\| 900\)/.test(script));

console.log(`\ntest-ui: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
