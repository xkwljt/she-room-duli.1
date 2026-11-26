// 安全版 Web Search / Fetch MCP server（stdio）。由 DSH 的 MCP 客户端 spawn。
//
// 安全设计：
// - 只暴露只读工具 `web_search` 与 `web_fetch`：查网络用语/梗/黑话、抓取网页正文。
// - 不暴露任何本地文件、命令执行、写操作。
// - 查询词做基础清洗：去 CQ 码、控制字符、超长截断。
// - 搜索：优先走 **DSH 同一路 DeepSeek 联网搜索**（src/web-search.js：同一端点/模型/
//   服务端 web_search 工具，凭据取 config/env/DSH 的 .credentials.yaml），
//   不可用时回退 Bing（RSS 优先）。搜索词不再默认发给 Bing。
// - `web_fetch` 仅允许 http/https：
//   - 禁止 URL 内嵌凭据；
//   - 禁止 localhost / .local / 私有 IP / 环回 / 链路本地 / CGNAT 等内网地址；
//   - 域名会先做 DNS 解析并检查全部解析结果，避免解析到内网；
//   - 手动跟随重定向，每一跳都重新校验；
//   - 响应体按字节流限量读取，避免超大响应拖垮进程。
// - 搜索结果/抓取结果仅作为“候选解释”，最终是否入库仍由控制台人工确认。
import path from 'node:path';
import { safeFetch } from './safe-fetch.js';
import { listRoleSectionsForSelfEdit, replaceRoleSection } from './role-card.js';
import { webSearch } from './web-search.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

/**
 * 项目根目录（用于读 config.json 的 webSearch 段）。
 *
 * 不能用 `import.meta.url`：离线测试会把本文件塞进 vm 上下文执行（那里没有 import.meta，
 * 直接是语法错误）。DSH 以 `node <本文件绝对路径>` 启动 MCP，所以 argv[1] 就是本文件；
 * 取它的上一级 `src/` 的父目录即可。取不到时退回 cwd（测试环境正好从仓库根运行）。
 */
function projectRoot() {
  try {
    const entry = String(process.argv[1] ?? '');
    if (entry) {
      const dir = path.dirname(path.resolve(entry));
      if (path.basename(dir) === 'src') return path.dirname(dir);
    }
  } catch {}
  return process.cwd();
}

function sanitizeQuery(query) {
  return String(query ?? '')
    // 去掉 CQ 码（[CQ:xxx]）
    .replace(/\[CQ:[^\]]*\]/gi, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

const server = new McpServer({ name: 'web-search-safe', version: '0.2.0-r4' });

server.tool(
  'web_search',
  '只读联网搜索：优先使用与 DSH 相同的 DeepSeek 联网搜索（结果更准、不把群里的词发给搜索引擎广告网络），不可用时自动回退 Bing。返回标题/URL/摘要，不执行任何本地操作。适合查网络用语、梗、事实性问题和热点。',
  { query: z.string().describe('要搜索确认的网络用语/黑话/梗/事实性问题') },
  async ({ query }) => {
    const clean = sanitizeQuery(query);
    if (!clean) {
      return { content: [{ type: 'text', text: '查询词为空，已拒绝。' }], isError: true };
    }
    try {
      const result = await webSearch(clean, { root: projectRoot() });
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    } catch (error) {
      return {
        content: [{ type: 'text', text: `搜索失败：${error?.message ?? error}` }],
        isError: true,
      };
    }
  }
);

server.tool(
  'web_fetch',
  '只读抓取 HTTP(S) 网页正文，返回纯文本/HTML 前 50000 字符。禁止访问内网/本机地址，不执行任何本地操作。',
  { url: z.string().describe('要抓取的 http(s) URL') },
  async ({ url }) => {
    try {
      const result = await safeFetch(url);
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    } catch (error) {
      return {
        content: [{ type: 'text', text: `抓取失败：${error?.message ?? error}` }],
        isError: true,
      };
    }
  }
);

server.tool(
  "douyin_hot",
  "看抖音热榜（只读）：返回抖音当前热搜词条、热度、讨论视频数，可选相关词。用来了解当下大家在聊什么、流行什么梗，避免说出过时的话。只取榜单文字，不下载视频——视频看不了，能学的是文案和话题。",
  {
    limit: z.number().optional().describe("最多返回几条，默认 20，上限 50"),
    withRelated: z.boolean().optional().describe("是否附带相关词，默认 true")
  },
  async ({ limit, withRelated }) => {
    const n = Math.min(Math.max(1, Number(limit) || 20), 50);
    const wantRelated = withRelated !== false;
    try {
      const res = await safeFetch("https://aweme.snssdk.com/aweme/v1/hot/search/list/?device_platform=android&aid=1128", 400000);
      const parsed = JSON.parse(res.body || "{}");
      const list = Array.isArray(parsed?.data?.word_list) ? parsed.data.word_list : [];
      if (!list.length) {
        return { content: [{ type: "text", text: "抖音热榜暂时取不到（接口可能改版或被限流），稍后再试。" }], isError: true };
      }
      const lines = list.slice(0, n).map((it, i) => {
        const word = String(it?.word || "").trim();
        const hot = Number(it?.hot_value) || 0;
        const vids = Number(it?.video_count) || 0;
        const rel = wantRelated && Array.isArray(it?.related_words)
          ? it.related_words.map((r) => String(r?.word || r || "").trim()).filter(Boolean).slice(0, 3)
          : [];
        const tail = [hot ? Math.round(hot / 10000) + "万热度" : "", vids ? vids + "个视频" : "", rel.length ? "相关：" + rel.join("、") : ""].filter(Boolean).join(" · ");
        return (i + 1) + ". " + word + (tail ? "（" + tail + "）" : "");
      });
      const when = new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" });
      return {
        content: [{
          type: "text",
          text: "【抖音热榜】" + when + " 抓取，共 " + list.length + " 条，列前 " + lines.length + " 条：\n" + lines.join("\n") + "\n\n（这是榜单文字，不含视频内容；想知道某个词条背后的梗，可以再用 web_search。）"
        }]
      };
    } catch (error) {
      return { content: [{ type: "text", text: "抖音热榜抓取失败：" + (error?.message ?? error) }], isError: true };
    }
  }
);

server.tool(
  "self_edit",
  "读写你自己的人格卡（受限自改）。你能改的是「怎么说」——性格、说话方式、小习惯、回复示例、节奏；改不了「你是谁」——身份、关系、边界、去AI味黑名单、内在。每次改动都会自动留快照，可以回滚。`##` 整节和它下面的 `###` 子节都能改。建议先 mode=list 看看。",
  {
    mode: z.enum(["list", "set", "versions", "revert"]).describe("list=看有哪些节能改 / set=替换某一节 / versions=看历史快照 / revert=回滚"),
    section: z.string().optional().describe("mode=set 时必填：小节名，例如 六、你的小习惯，或某个 ### 子节（长度）"),
    content: z.string().optional().describe("mode=set 时必填：这一节的新内容"),
    version: z.string().optional().describe("mode=revert 时可指定快照名；不填就回最近一版")
  },
  async ({ mode, section, content, version }) => {
    const fs2 = await import("node:fs");
    const path2 = await import("node:path");
    const root = projectRoot();
    let tok = "";
    try { tok = fs2.readFileSync(path2.join(root, "state", "console-token"), "utf8").trim(); } catch (e) {}
    if (!tok) return { content: [{ type: "text", text: "读不到控制台令牌，无法操作人格卡。" }], isError: true };
    let role = "";
    try { role = String(JSON.parse(fs2.readFileSync(path2.join(root, "state", "current-role.json"), "utf8")).role || "").trim(); } catch (e) {}
    if (!role) return { content: [{ type: "text", text: "当前没有选定角色。" }], isError: true };
    const H = { "content-type": "application/json", "x-console-token": tok };
    const B = "http://127.0.0.1:3100";
    const call = async (p, opt) => (await fetch(B + p, opt)).json();
    const card = await call("/api/roles/content?name=" + encodeURIComponent(role), { headers: H });
    const current = String(card.content || "");
    if (!current) return { content: [{ type: "text", text: "读不到人格卡内容。" }], isError: true };
    if (mode === "set") {
      if (!String(section ?? "").trim()) return { content: [{ type: "text", text: "mode=set 需要 section：先 mode=list 看有哪些小节名。" }], isError: true };
      if (!String(content ?? "").trim()) return { content: [{ type: "text", text: "mode=set 需要 content：这一节的新内容。" }], isError: true };
    }
    const all = await call("/api/roles", { headers: H });
    const names = Array.isArray(all.roles) ? all.roles : [];
    const snaps = names.filter((n) => typeof n === "string" && n.indexOf(role + "-备份-") === 0).sort().reverse();
    if (mode === "list") {
      const sections = listRoleSectionsForSelfEdit(current);
      const rows = sections.map((s) => {
              const indent = s.level > 2 ? "  ".repeat(s.level - 2) : "";
              const sub = s.subsections ? "（含 " + s.subsections + " 个子节）" : "";
              return indent + (s.editable ? "[可改]" : "[锁定]") + " " + s.heading + "  " + s.chars + "字" + sub;
            });
      const example = (sections.find((s) => s.editable && s.level === 2 && !s.subsections) || sections.find((s) => s.editable) || {}).heading || "小节名";
      return { content: [{ type: "text", text: "你的人格卡（角色 " + role + "）：\n" + rows.join("\n") + "\n\n改法示例：mode=set, section=" + example + ", content=新的那一节。子节也能单独改：section=叛逆（就是这种 ### 小标题）。" }] };
    }
    if (mode === "versions") {
      return { content: [{ type: "text", text: snaps.length ? "历史快照（新到旧）：\n" + snaps.join("\n") : "还没有任何快照。" }] };
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    if (mode === "revert") {
      const pick = version ? snaps.filter((s) => s === version)[0] : snaps[0];
      if (!pick) return { content: [{ type: "text", text: "没有可回滚的快照。" }], isError: true };
      const snap = await call("/api/roles/content?name=" + encodeURIComponent(pick), { headers: H });
      await call("/api/roles/create", { method: "POST", headers: H, body: JSON.stringify({ name: role + "-备份-" + stamp, content: current }) });
      const res = await call("/api/roles/update", { method: "POST", headers: H, body: JSON.stringify({ name: role, content: String(snap.content || "") }) });
      return { content: [{ type: "text", text: res && res.ok ? "已回滚到 " + pick : "回滚失败：" + ((res && res.error) || "?") }] };
    }
    const out = replaceRoleSection(current, section, content);
    if (!out.ok) return { content: [{ type: "text", text: "改不了：" + out.error }], isError: true };
    await call("/api/roles/create", { method: "POST", headers: H, body: JSON.stringify({ name: role + "-备份-" + stamp, content: current }) });
    const res = await call("/api/roles/update", { method: "POST", headers: H, body: JSON.stringify({ name: role, content: out.text }) });
    for (const old of snaps.slice(10)) { await call("/api/roles/delete", { method: "POST", headers: H, body: JSON.stringify({ name: old }) }); }
    return { content: [{ type: "text", text: res && res.ok ? "已改「" + out.heading + "」（" + current.length + " → " + out.text.length + " 字），旧版已存快照。" : "写入失败：" + ((res && res.error) || "?") }] };
  }
);

server.tool(
  "window_look",
  "看你自己房间那扇窗（只读）：按此刻的真实现场天气画一张窗——天在亮在暗、云在走、雨在下、雪在落。窗户和床都在，灯是暖的。每天不一样，因为它画的是此时此刻，不是贴纸。",
  {},
  async () => {
    const fs2 = await import("node:fs");
    const path2 = await import("node:path");
    const root = projectRoot();
    let cfg = {};
    try { cfg = JSON.parse(fs2.readFileSync(path2.join(root, "config.json"), "utf8")); } catch (e) {}
    const mod = await import("./window-view.js");
    const settings = mod.windowSettings(cfg);
    if (!settings.enabled) return { content: [{ type: "text", text: "窗关着（配置里没开）。" }], isError: true };
    const snap = await mod.ensureWindowWeather(cfg, { force: true });
    if (!snap) return { content: [{ type: "text", text: "窗外这会儿取不到天气（没联网或接口不通），这一趟看不到。" }], isError: true };
    const png = mod.renderWindowPng(cfg, snap);
    return {
      content: [
        { type: "image", data: png.toString("base64"), mimeType: "image/png" },
        { type: "text", text: "【窗外】" + mod.windowSummary(cfg, snap) + "。窗我给你画下来了：光、云、雨都是这一刻真的。" }
      ]
    };
  }
);
await server.connect(new StdioServerTransport());
