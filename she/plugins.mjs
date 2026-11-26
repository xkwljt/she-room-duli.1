// 任务桥：书桌上的事要联动外部插件（比如 harness 里的刷抖音插件）。
//
// 两条路都发，谁接得住算谁的：
//   ① postMessage 给宿主窗口（演出页被 iframe 进 harness 时用这条）
//   ② POST /api/task —— serve.mjs 会入队，插件可以来拉；配了 PLUGIN_URL 就由 serve 转发
// 两条都不通也不影响演出：她照样坐到书桌前、照样走回来。
// 插件挂了不能把演出拖死，所以这里全部 try/catch 静默。

const CHANNEL = 'she';

export class TaskBridge {
  constructor(model, options = {}) {
    this.model = model;
    this.endpoint = options.endpoint ?? '/api/task';
    this.post = options.post ?? defaultPost();
    this.fetchJson = options.fetchJson ?? defaultFetch();
    this.current = null;         // 正在跑的任务名
  }

  label(name) {
    return this.model?.plugins?.[name]?.label || name;
  }

  // 返回 true 表示这个任务是登记过的（没登记过的也照发，只是没有 label）
  known(name) {
    return Boolean(this.model?.plugins?.[name]);
  }

  send(message) {
    try { this.post?.({ channel: CHANNEL, ...message }); } catch { /* 宿主没在听 */ }
    if (this.fetchJson) {
      this.fetchJson(this.endpoint, message).catch(() => {});
    }
  }

  start(name) {
    if (!name) return;
    this.current = name;
    this.send({ type: 'task.start', name, label: this.label(name), at: Date.now() });
  }

  stop(name) {
    const which = name || this.current;
    if (!which) return;
    this.current = null;
    this.send({ type: 'task.stop', name: which, label: this.label(which), at: Date.now() });
  }
}

function defaultPost() {
  if (typeof window === 'undefined') return null;
  return (message) => {
    for (const target of [window.parent, window.opener]) {
      if (target && target !== window) {
        try { target.postMessage(message, '*'); } catch { /* 跨域窗口 */ }
      }
    }
  };
}

function defaultFetch() {
  if (typeof fetch !== 'function') return null;
  return (url, body) => fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
}

// 宿主反过来控制演出时用的监听：harness 可以直接 postMessage {channel:'she', type:'command', text}
export function onHostCommand(handler) {
  if (typeof window === 'undefined') return () => {};
  const listener = (event) => {
    const data = event.data;
    if (!data || data.channel !== CHANNEL) return;
    if (data.type === 'command' || data.type === 'event') handler(data);
  };
  window.addEventListener('message', listener);
  return () => window.removeEventListener('message', listener);
}
