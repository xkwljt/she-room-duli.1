// 人格卡（roles/<名称>.md）的解析与「按仿真模式取用」。
//
// 为什么要分模式：
//   一代仿真（reserved）用空格分条、用 [SILENT] 表示沉默；
//   二代仿真（reserved2）必须用工具发言（qq_send_message 的数组分条），没有 [SILENT]。
//   同一张人格卡被两种模式共用时，一代专属指令会与二代工具协议冲突。
// 以前靠 currentRoleHintV2() 对正文做「逐行猜测 + 正则过滤」，既容易误伤又说不清边界。
//
// 现在改为显式标记：在标题里写模式，桥接只取当前模式适用的小节。
//   ## 表情包体系 〔二代〕      → 只在 reserved2 注入
//   ## 分条方式 〔一代〕        → 只在 reserved/chat 注入
//   ## 你是谁                   → 两种模式都注入
// 标记会在注入前从标题里去掉，模型看到的始终是干净的小节标题。
export const ROLE_INJECT_MODES = ['v1', 'v2'];

// 模式标记：`〔二代〕` / `[v2]` / `（reserved2）` 等写法都认。
const MODE_TAGS = [
  { mode: 'v2', re: /[\[〔（(]\s*(?:二代|2\s*代|v2|reserved2)\s*[\]〕）)]/gi },
  { mode: 'v1', re: /[\[〔（(]\s*(?:一代|1\s*代|v1|reserved)\s*[\]〕）)]/gi },
];

function detectMode(heading) {
  for (const tag of MODE_TAGS) {
    tag.re.lastIndex = 0;
    if (tag.re.test(heading)) return tag.mode;
  }
  return 'all';
}

function stripModeTags(heading) {
  let out = String(heading);
  for (const tag of MODE_TAGS) {
    tag.re.lastIndex = 0;
    out = out.replace(tag.re, '');
  }
  return out.replace(/[ \t]+$/, '').replace(/[ \t]{2,}/g, ' ').trim();
}

/**
 * 按标题把人格卡拆成小节。
 * @returns {{mode: 'all'|'v1'|'v2', heading: string|null, lines: string[]}[]}
 */
export function parseRoleSections(text) {
  const sections = [];
  let current = null;
  for (const line of String(text ?? '').split('\n')) {
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (!heading) {
      if (!current) {
        current = { mode: 'all', heading: null, lines: [] };
        sections.push(current);
      }
      current.lines.push(line);
      continue;
    }
    const title = stripModeTags(heading[2]);
    current = { mode: detectMode(heading[2]), heading: title, lines: [`${heading[1]} ${title}`] };
    sections.push(current);
  }
  return sections;
}

/**
 * 取出某次仿真真正要注入的人格文本（已去掉模式标记）。
 * @param {'v1'|'v2'} mode
 */
export function selectRoleText(text, mode) {
  const want = mode === 'v1' ? 'v1' : 'v2';
  return parseRoleSections(text)
    .filter((section) => section.mode === 'all' || section.mode === want)
    .map((section) => section.lines.join('\n'))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 报告每个小节在当前模式下是否会被注入，供控制台预览。
 * @param {'v1'|'v2'} mode
 */
export function roleSectionReport(text, mode) {
  const want = mode === 'v1' ? 'v1' : 'v2';
  return parseRoleSections(text).map((section) => ({
    heading: section.heading ?? '(开头部分)',
    mode: section.mode,
    injected: section.mode === 'all' || section.mode === want,
    chars: section.lines.join('\n').trim().length,
  }));
}

/** 统计各模式的字符数，用于控制台提示「去掉另一模式的专属小节后还剩多少」。 */
export function roleCharStats(text) {
  const source = String(text ?? '');
  const sections = parseRoleSections(source);
  const sum = (list) => list.reduce((total, section) => total + section.lines.join('\n').trim().length, 0);
  return {
    total: source.length,
    common: sum(sections.filter((section) => section.mode === 'all')),
    v1Only: sum(sections.filter((section) => section.mode === 'v1')),
    v2Only: sum(sections.filter((section) => section.mode === 'v2')),
    v1: selectRoleText(source, 'v1').length,
    v2: selectRoleText(source, 'v2').length,
  };
}

// 一代仿真遗留指令：未加模式标记时，这些行在二代下会被兜底过滤。
// 正确做法是给所在小节加上 〔一代〕 标记。
export const GEN1_ROLE_LINE_RE = /\[SILENT\]|空格分隔|按空格|用空格|空格分句|空格代表|自动转发|回复会自动|输出\s*\[SILENT\]/i;

// ── 人格卡的「受限自改」────────────────────────────────────────────────────
//
// 设计前提（改动前必读）：人格卡是她**每一轮都会读到**的提示词。允许她改写它，等于允许
// 对话影响她的自我定义 —— 这是个正反馈环（她改卡 → 卡影响她 → 她再改卡）。真人靠外部
// 世界校正，她没有。所以这里不是给她一支笔，而是给她一支**只能在指定格子里写字**的笔：
//   · 白名单：只有 SELF_EDITABLE_PREFIXES 里的小节能被替换，其余一律拒绝；
//   · 按节替换：不做整卡重写，所以她不可能误删别的小节；
//   · 长度上限：单节有字数帽，防止把卡写成小作文；
//   · 敏感串拒绝：卡每轮进上下文，泄露面比聊天记录大得多，不许把凭据写进去。
// 身份（你是谁/关系）、底线（边界/黑名单）、内在（你心里怎么想）永久锁定 ——
// 那几节是「她是谁」，不是「她怎么说」。

/** 她可以自己改写的小节（按标题前缀匹配，容忍标点差异）。 */
export const SELF_EDITABLE_PREFIXES = [
  "六、性格",
  "七、你怎么说话",
  "八、你的小习惯",
  "十二、节奏",
];

/** 永久锁定的小节（写出来是为了能对她说清楚；真正的闸门是上面的白名单）。 */
export const SELF_LOCKED_PREFIXES = [
  "一、你是谁",
  "二、你是怎么来的",
  "三、你想要什么",
  "四、你怕什么",
  "五、你和他的关系",
  "九、关于",
  "十、边界",
  "十一、你的本子",
  "十三、你会变",
];

/** 单节字数上限。 */
export const SELF_EDIT_SECTION_MAX_CHARS = 1600;

function normKey(value) {
  return String(value ?? "").replace(/\s+/g, "").trim();
}

// ── 层级解析（只服务于「受限自改」）──────────────────────────────────────
// 注入用的 parseRoleSections 必须按标题拍平：模式标记是逐标题判定的，拍平才对得上。
// 但「改某一节」需要归属：`## 四、说话方式` 必须包含它下面的 `### 长度`，
// 否则 ## 节只剩标题下那行（三、性格 显示 0 字，5 个子节 664 字全在节外），
// 而 ### 子节独立成块、标题又命中不了白名单，于是全部锁死。
// 所以自改这份单独按层级切块，注入路径一行不动。

/**
 * 把人格卡切块：每块覆盖「标题行 + 自己的正文 + 更深的子节」，到下一个同级或更高级标题为止。
 * @returns {{index:number, level:number, heading:string, end:number, parent:object|null, children:object[]}[]}
 */
export function parseRoleBlocks(text) {
  const lines = String(text ?? "").split("\n");
  const heads = [];
  lines.forEach((line, index) => {
    const m = /^(#{1,6})\s+(.*)$/.exec(line);
    if (m) heads.push({ index, level: m[1].length, heading: stripModeTags(m[2]) });
  });
  const blocks = heads.map((h) => {
    let end = lines.length;
    for (const next of heads) {
      if (next.index > h.index && next.level <= h.level) { end = next.index; break; }
    }
    return { index: h.index, level: h.level, heading: h.heading, end, parent: null, children: [] };
  });
  for (let i = 0; i < blocks.length; i++) {
    for (let j = i - 1; j >= 0; j--) {
      if (blocks[j].level < blocks[i].level) { blocks[i].parent = blocks[j]; blocks[j].children.push(blocks[i]); break; }
    }
  }
  return blocks;
}

function blockChain(block) {
  const chain = [];
  for (let cur = block; cur; cur = cur.parent) chain.push(cur);
  return chain;
}

/** 可改 = 自己或任一父级的标题命中白名单（所以 ### 子节跟着父节一起放行）。 */
function isEditableBlock(block) {
  return blockChain(block).some((node) => SELF_EDITABLE_PREFIXES.some((p) => normKey(node.heading).startsWith(normKey(p))));
}

/** 块自己的正文（不含子节）。 */
function blockOwnLines(lines, block) {
  return lines.slice(block.index + 1, block.children.length ? block.children[0].index : block.end);
}

/** 块的整体正文（含子节，也就是 set 这一块时会替换掉的全部内容）。 */
function blockSpanLines(lines, block) {
  return lines.slice(block.index + 1, block.end);
}

const SELF_EDIT_CREDENTIAL_RE = /(x-console-token|console-token|bearer\s+\S{20,}|[0-9a-f]{40,})/i;

function findBlockByKey(blocks, key) {
  const k = normKey(key);
  if (!k) return null;
  const exact = blocks.filter((b) => normKey(b.heading) === k);
  if (exact.length === 1) return exact[0];
  const hits = blocks.filter((b) => normKey(b.heading).includes(k));
  return hits.length === 1 ? hits[0] : null;
}

/** 列出所有小节（含 ### 子节）+ 是否可改 + 字数，供她（和控制台）看清边界。 */
export function listRoleSectionsForSelfEdit(text) {
  const lines = String(text ?? "").split("\n");
  // 整卡标题（# 级）不是可改的小节：列出来只会显示成「5616 字（含 14 个子节）」，误导。
  return parseRoleBlocks(text).filter((block) => block.level > 1).map((block) => ({
    heading: block.heading,
    level: block.level,
    editable: isEditableBlock(block),
    // chars = set 这一块会替换掉的正文长度（父节含子节）；ownChars = 它自己的正文。
    chars: blockSpanLines(lines, block).join("\n").trim().length,
    ownChars: blockOwnLines(lines, block).join("\n").trim().length,
    subsections: block.children.length,
  }));
}

/**
 * 替换某一节的正文（标题行保留）。
 * 目标是 ## 且带 ### 子节时，正文必须自带标题，否则会静默把子节一起抹掉 —— 直接拒绝。
 * @returns {{ok:true, heading:string, text:string}|{ok:false, error:string}}
 */
export function replaceRoleSection(text, key, newContent) {
  const src = String(text ?? "");
  const lines = src.split("\n");
  const blocks = parseRoleBlocks(src);
  const target = findBlockByKey(blocks, key);
  if (!target) {
    const k = normKey(key);
    const near = blocks.filter((b) => b.level > 1 && k && normKey(b.heading).includes(k));
    if (near.length > 1) {
      return {
        ok: false,
        error: "有 " + near.length + " 个小节都含有「" + key + "」：" + near.map((b) => "「" + b.heading + "」").join("、")
          + "。把 section 写完整一点（list 里的标题整行都认）。",
      };
    }
    return { ok: false, error: "找不到小节「" + key + "」。先用 list 看有哪些小节。" };
  }
  if (target.level === 1) {
    return { ok: false, error: "「" + target.heading + "」是整张卡的标题行，没有可改的正文。" };
  }
  if (!isEditableBlock(target)) {
    return { ok: false, error: "「" + target.heading + "」是锁定的，不能改（那是「你是谁」，不是「你怎么说」）。" };
  }
  const body = String(newContent ?? "").replace(/\r\n/g, "\n").trim();
  if (!body) return { ok: false, error: "内容为空。" };
  if (body.length > SELF_EDIT_SECTION_MAX_CHARS) {
    return { ok: false, error: "这一节最多 " + SELF_EDIT_SECTION_MAX_CHARS + " 字，你写了 " + body.length + " 字，先精简。" };
  }
  if (SELF_EDIT_CREDENTIAL_RE.test(body)) {
    return { ok: false, error: "内容里像是混进了凭据/令牌，已拒绝写入（人格卡每轮都会进上下文）。" };
  }
  // 实测调用记录（state/tool-calls.jsonl）里她常把节标题也写进 content。
  // 标题行本来就会保留，再留一份就变成正文里的一行纯文本，写之前把这段重复剥掉。
  let bodyLines = body.split("\n");
  const headKey = normKey(target.heading);
  if (headKey && normKey(bodyLines[0].replace(/^#{1,6}\s*/, "")) === headKey) {
    bodyLines = bodyLines.slice(1);
    while (bodyLines.length && !bodyLines[0].trim()) bodyLines = bodyLines.slice(1);
    if (!bodyLines.length) return { ok: false, error: "内容只有标题，没有正文。" };
  }
  if (target.children.length && !bodyLines.some((line) => /^#{1,6}\s/.test(line))) {
    const names = target.children.map((c) => "「" + c.heading + "」").join("、");
    return {
      ok: false,
      error: "「" + target.heading + "」下面还有子节：" + names + "。整节替换会连它们一起换掉 —— "
        + "要么把子节标题（### ）一起写进 content，要么直接 set 到那个子节。",
    };
  }
  const rebuilt = [
    ...lines.slice(0, target.index + 1),
    "",
    ...bodyLines,
    "",
    ...lines.slice(target.end),
  ];
  return { ok: true, heading: target.heading, text: rebuilt.join("\n").replace(/\n+$/, "\n") };
}
