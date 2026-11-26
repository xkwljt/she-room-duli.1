// 只读自检：给「3 检查连接状态.bat」和一键启动收尾用。
// 不写任何状态、不改任何配置，关掉也没有副作用。
const MAIN = 'http://127.0.0.1:8790';
const MIRROR = 'http://127.0.0.1:8780';
const BRIDGE = 'http://127.0.0.1:3100';

const probe = async (url, ms = 1800) => {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(ms) });
    let j = null;
    try { j = await r.json(); } catch {}
    return { up: true, status: r.status, j };
  } catch (e) {
    return { up: false, err: String((e && e.message) || e) };
  }
};
const mark = (v) => v === null ? '[?]' : (v ? '[OK]' : '[X ]');
const row = (name, ok, detail) => console.log('  ' + mark(ok) + ' ' + name + ' : ' + detail);

(async () => {
  console.log('');
  console.log('  她的房间 - 连接状态');
  console.log('  --------------------------------------------------');
  const main = await probe(MAIN + '/api/health');
  row('房间服务 8790', main.up && main.status === 200,
    main.up ? 'HTTP ' + main.status : '没起来 -> 双击「2 打开她的房间.bat」');

  // 版本自查：8790 在线不等于跑的是磁盘上这一份代码。health 里的 version 必须对得上
  // 这一行的 EXPECTED，否则双击 2 会自动停旧起新（`_launch-room.bat` 用同一个字符串）。
  const EXPECTED = 'v0.61';
  const running = String((main.j && main.j.version) || '') || (main.j && main.j.artwork ? 'v0.17' : '');
  const upToDate = main.up && running === EXPECTED;
  row('代码版本 ' + EXPECTED, main.up ? upToDate : null,
    !main.up ? '房间服务没起来' : upToDate
      ? '跑的就是磁盘上这一份'
      : '跑的是 ' + (running || '未知旧版') + ' -> 双击「2 打开她的房间.bat」自动升级');
  row('出图 / 收笔 / 发画', main.up ? Boolean(main.j && main.j.artwork) : null,
    main.up ? (main.j?.artwork ? '开：画完自己收笔，她自己说发才发（发布由她发起）' : '旧版没有这块')
      : '房间服务没起来');

  // 画板服务（ComfyUI 8188）：在线才画真图。没起不是故障——她会退回本地简笔画，
  // 照样收笔、照样能发，只是画的没那么像。所以只提示怎么开，不报错。
  const comfy = await probe('http://127.0.0.1:8188/system_stats', 2500);
  const cdev = (comfy.j && Array.isArray(comfy.j.devices) ? comfy.j.devices[0] : null) || {};
  const gb = (n) => (Number(n) > 0 ? (Number(n) / 1073741824).toFixed(1) + 'G' : '?');
  row('画板服务 8188', comfy.up,
    comfy.up
      ? '在线，' + String(cdev.name || '显卡').replace(/^cuda:\d+\s+/, '') +
        '，显存空闲 ' + gb(cdev.vram_free) + '，出真图约 12 秒'
      : '没起 -> 双击「7 启动画板服务(ComfyUI).bat」；没起时她改画简笔画');

  const mirror = await probe(MIRROR + '/api/room');
  row('只读镜像 8780', mirror.up,
    mirror.up ? 'HTTP ' + mirror.status + '，桥接从这里读她的处境' : '没起来，桥接会读不到处境');

  const bridge = await probe(BRIDGE + '/api/presence');
  row('桥接 3100', bridge.up,
    bridge.up ? '端口在线' + (bridge.status === 401 ? '（要令牌，正常）' : '')
              : '没起来 -> 双击「1 一键启动全部.bat」');

  const link = await probe(MAIN + '/api/link');
  if (link.up && link.j) {
    const seg = link.j.segments || {};
    const parts = Object.keys(seg).map(k => k + '=' + (seg[k] === true ? '通' : seg[k] === false ? '断' : String(seg[k])));
    row('三段链路', Boolean(link.j.linked),
      (link.j.mode || '?') + ' / linked=' + link.j.linked +
      (parts.length ? ' / ' + parts.join(' ') : '') +
      (link.j.reason ? ' / ' + link.j.reason : ''));
  } else {
    row('三段链路', false, '读不到（房间服务没起来）');
  }

  const pageCount = (j) => {
    const raw = (j || {}).pages;
    return typeof raw === 'number' ? raw : (Array.isArray(raw) ? raw.length : null);
  };
  let n = pageCount(main.j);
  // 刚打开页面时它还没来得及上报，再给它几秒，别把「正在连」误报成故障。
  if (n === 0) {
    await new Promise(r => setTimeout(r, 2500));
    const again = await probe(MAIN + '/api/health');
    if (again.up) n = pageCount(again.j);
  }
  row('演出页在线', n === null || n === 0 ? null : true,
    n === null ? '读不到' : n + ' 个页面' +
      (n === 0 ? ' -> 刚打开就再等几秒，或浏览器里 Ctrl+F5 刷新' : '，她已经在房间里'));

  console.log('  --------------------------------------------------');
  console.log('  页面地址 : ' + MAIN + '/player-v9.html');
  if (!main.up) console.log('  下一步   : 双击「2 打开她的房间.bat」');
  else if (!upToDate) console.log('  下一步   : 双击「2 打开她的房间.bat」把旧代码换成新版');
  else if (n === 0) console.log('  下一步   : 等页面加载出来，或在浏览器里 Ctrl+F5 刷新');
  else if (!bridge.up) console.log('  下一步   : 桥接没起来，双击「1 一键启动全部.bat」');
  else console.log('  一切就绪 : 她已经在房间里了');
  console.log('');
})();
