/*
 * xyblue135 · files-diy
 * 类型：xyblue135 开源插件
 * 说明：入口级笔记定位器。核心是「键盘流 + 拼音首字母」：
 *       - 输入 fzdl 就能找到「反向代理负载均衡」（标题逐字转拼音首字母后做子序列匹配）
 *       - 空格分词 AND；/分类 过滤目录；#标签 过滤标签；@状态 过滤 done/undone/open/unopen
 *       - ↑↓ 选择，Enter 当前标签打开，Ctrl+Enter 新标签，Shift+Enter 分屏，Alt+C 复制路径
 *       索引走 Obsidian 的 metadataCache（内存），首次打开面板时惰性构建，不拖慢启动。
 *       拼音表由 lib/pinyin.js 提供（GB2312 一级字库 + 库内实际用字，pypinyin 数据生成）。
 */
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const obsidian_1 = require("obsidian");

/* 白名单：只有「库根下的这些目录」纳入管理，其余文件夹（以及库根散文件）一概不看。
 * 写目录名或相对库根的路径都行，例如 "00-files-diy-files-diy-files-diy-files-diy"。
 * 留空 = 管全库（仅为兼容旧配置，不推荐）。 */
const DEFAULT_WHITELIST = ["00-files-diy-files-diy-files-diy-files-diy"];

/* 白名单统一成「去掉首尾斜杠的相对路径数组」：允许用户写多行、逗号分隔，或只写目录名 */
function normalizeWhitelist(v) {
    const list = Array.isArray(v) ? v : String(v == null ? "" : v).split(/[\n,，]/);
    return list
        .map((s) => String(s == null ? "" : s).trim().replace(/^\/+|\/+$/g, ""))
        .filter(Boolean);
}

/* 路径是否落在白名单目录内。roots 为空 = 接管全库（兼容旧配置）。
 * 必须带 "/" 边界，否则 "00-files-diy" 会误吃 "00-files-diy-old/x.md"。 */
function pathInWhitelist(p, roots) {
    const list = normalizeWhitelist(roots);
    if (!list.length) return true;
    return list.some((r) => p === r || p.indexOf(r + "/") === 0);
}

const RECENT_MAX = 40;          // 「最近打开」只留这么多条，够回看，又不至于把 data.json 撑大

const DEFAULT_SETTINGS = {
    whitelist: DEFAULT_WHITELIST.slice(),
    pinyinEnabled: true,
    markUndone: true,
    autoOpenPanel: true,        // 启动时在左侧栏打开干净目录树
    ribbonIcon: false,          // 不往最左边那根竖条加图标
    defaultExpandDepth: 1,      // 首次展开到第几层
    showStatusDot: true,
    showMetaFlags: true,        // 行尾时效文字（私密不再画方块，改整行 30% 透明度）
    showFreshAll: true,         // true = 每行都显示可用/部分可用/不可用；false = 只显示需要处理的
    /* 第二行补充信息 —— 默认全关：左侧栏不拉宽时一行放不下，开了要给面板留地方。
     * 三项都只出现在第二行（2026-12-09 起，哪怕只剩一个日期也不再挤回第一行）。 */
    showAiTitle: false,         // AI_title：全部候选标题（《A》《B》），与笔记名重复的那个跳过
    showAiTags: false,          // AI_tags（最多 2 个）
    showUpdated: false,         // updated 时间戳
    /* 「让 AI 建议目录」弹窗里，结构文本要不要带已有文章名。
     * 默认**关**：只给目录（约 4.4 KB）就够判断大类，题目量上千后带标题要 25 KB 以上，
     * 纯浪费 token；需要更准的时候在弹窗里勾一下就行。 */
    aiPromptWithNotes: false,
    staleDays: 90,              // 筛「未完成」时，超过这么多天没更新算搁置（原待完成工作台的阈值）
    expandedDirs: null,         // null = 未初始化，按 defaultExpandDepth 展开
    /* 最近在面板里点开过的笔记：[{path, t}]，最新的在前，最多 40 条。
     * 只是本地面板的使用记录（存在 data.json），不写进笔记、不进 frontmatter。 */
    recentNotes: [],

    /* ---- Token 统计（2026-12-09 由 char-count-updater 并入） ----
     * 只写已存在的 token_count 键（模板里本来就有），不新建任何字段。
     * 口径与原插件完全一致：正文字符数（去掉 frontmatter、CRLF 折成 LF）× 统一倍率 0.55，
     * 或中英分拆。保持一致的原因：库里 766 篇的历史值都是这套算的，换口径等于全库值跳变。 */
    tokenCountEnabled: true,
    tokenDebounceMs: 5000,      // 停止编辑多久后重算
    tokenSplitMode: false,      // false = 统一倍率；true = 中英分拆
    tokenUnifiedFactor: 0.55,
    tokenCnFactor: 0.5,
    tokenEnFactor: 0.25,
};

/* ---------------- 拼音表 ---------------- */

let PINYIN_MAP = null;          // 汉字 -> 首字母（大写），构建一次
let PINYIN_PROMISE = null;

function buildPinyinMap(groups) {
    const map = new Map();
    for (const letter of Object.keys(groups)) {
        const s = groups[letter];
        for (let i = 0; i < s.length; i++) map.set(s[i], letter);
    }
    return map;
}

/* 通过 <script> 载入 lib/pinyin.js（与 docs-nav 加载 echarts 的方式一致），挂 window */
function ensurePinyin(app, pluginDir) {
    if (PINYIN_MAP) return Promise.resolve(PINYIN_MAP);
    if (PINYIN_PROMISE) return PINYIN_PROMISE;
    PINYIN_PROMISE = new Promise((resolve) => {
        const finish = () => {
            const groups = (typeof window !== "undefined" && window.QUICK_FIND_PINYIN) || null;
            PINYIN_MAP = groups ? buildPinyinMap(groups) : new Map();
            resolve(PINYIN_MAP);
        };
        if (typeof window !== "undefined" && window.QUICK_FIND_PINYIN) return finish();
        try {
            const script = document.createElement("script");
            script.src = app.vault.adapter.getResourcePath(pluginDir + "/lib/pinyin.js");
            script.onload = finish;
            script.onerror = () => {
                // 拼音表缺失不致命：搜索降级为纯文本匹配
                console.warn("[files-diy] lib/pinyin.js 加载失败，拼音搜索已降级");
                PINYIN_MAP = new Map();
                resolve(PINYIN_MAP);
            };
            document.head.appendChild(script);
        } catch (e) {
            PINYIN_MAP = new Map();
            resolve(PINYIN_MAP);
        }
    });
    return PINYIN_PROMISE;
}

/* ---------------- 文本工具 ---------------- */

const CJK_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;
const ALNUM_RE = /[a-z0-9]/i;

/* 名字 -> { py, index }：py 是逐字首字母/原字符的紧凑串，index[i] 是 name[i] 在 py 中的位置（-1 表示不贡献） */
function buildPy(name) {
    let py = "";
    const index = new Int32Array(name.length).fill(-1);
    for (let i = 0; i < name.length; i++) {
        const ch = name[i];
        if (CJK_RE.test(ch)) {
            const letter = PINYIN_MAP ? PINYIN_MAP.get(ch) : null;
            if (letter) {
                index[i] = py.length;
                py += letter.toLowerCase();
            }
        } else if (ALNUM_RE.test(ch)) {
            index[i] = py.length;
            py += ch.toLowerCase();
        }
    }
    return { py, index };
}

function escapeHtml(s) {
    return String(s == null ? "" : s)
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/* 子序列匹配：返回 {score, positions}，不匹配返回 null */
function fuzzy(py, token) {
    if (!py || !token) return null;
    let i = 0, j = 0, score = 0, last = -1;
    const positions = [];
    while (i < py.length && j < token.length) {
        if (py[i] === token[j]) {
            score += last === i - 1 ? 12 : 4;
            positions.push(i);
            last = i;
            j++;
        }
        i++;
    }
    if (j < token.length) return null;
    score -= positions[0] * 0.5;      // 起点越靠后扣分
    return { score, positions };
}

/* 把 py 中的命中位置映射回名字字符位置，用于高亮 */
function positionsToChars(item, positions) {
    const out = [];
    const idx = item.pyIndex;
    if (!idx) return out;
    for (let c = 0; c < idx.length; c++) {
        const p = idx[c];
        if (p < 0) continue;
        if (positions.indexOf(p) >= 0) out.push(c);
    }
    return out;
}

/* 名字高亮：字符位置集合 -> HTML */
function highlightName(name, charPositions) {
    if (!charPositions || !charPositions.length) return escapeHtml(name);
    const set = new Set(charPositions);
    let html = "";
    let open = false;
    for (let i = 0; i < name.length; i++) {
        const hit = set.has(i);
        if (hit && !open) { html += "<mark class=\"qf-hit\">"; open = true; }
        if (!hit && open) { html += "</mark>"; open = false; }
        html += escapeHtml(name[i]);
    }
    if (open) html += "</mark>";
    return html;
}

/* ---------------- 索引 ---------------- */

/* status 与 visibility 是两个独立维度：全库有 8 篇 done+unopen、2 篇 undone+open，
 * 合成一个字段会丢信息。早期代码把 open/unopen 一起塞进 STATUS_KEYS，item.status 却只读
 * fm.status（全库只有 done/undone），导致 @open / @unopen 永远匹配不到任何笔记。 */
const DONE_KEYS = ["done", "undone"];
const VIS_KEYS = ["open", "unopen"];
const STATUS_KEYS = DONE_KEYS.concat(VIS_KEYS);   // 兼容旧引用
const STATUS_LABEL = { done: "完成", undone: "未完成", open: "公开", unopen: "私密" };
/* 时效三档：2026-12-08 起 frontmatter 里就是纯文本，不再带灯 */
const FRESH_LABEL = { fresh: "可用", stale: "部分可用", old: "不可用" };

/* 搜索框下面的常用命令：点一下填进输入框，再点一下取消。
 * 一键只看一项：点按钮会换掉其它 @ 条件（想组合就自己手打「@undone @缺元」），
 * 所以这里每一项都必须是「一眼能看懂、单独看有意义」的体检项。
 *
 * 按「查什么」分成两组，每组一行小标题：
 *   结构 —— 元数据本身对不对（缺失、键名、值、位置），跟正文无关；
 *   内容 —— 文章写得怎么样、还准不准。
 * 分组的用处：一眼看出「这批结果是在查元数据还是在查文章」，
 * 也免得把「缺元」和「未完成」当成同一类东西加在一起。 */
const PRESET_GROUPS = [
    {
        label: "文章结构判断",
        items: [
            { label: "缺元", token: "@缺元", hint: "AI_title / AI_tags / AI_technical_depth / AI_summary_short 缺任一项" },
            { label: "键名错误", token: "@未知键", hint: "frontmatter 里有插件不认识的键（拼错最常见，如 visibilit / AI_tile）" },
            { label: "内容校验", token: "@格式", hint: "元数据内容正则校验：14 键里有值不合规（纯本地正则，不调用 AI）" },
            { label: "名字格式", token: "@名字", hint: "md 文件名 / 所在目录名不合规：含空格、# % [ ] | ^ 等保留字符、以 . 开头/结尾、过长（>60 字）。只管结构，不改名" },
            { label: "异名", token: "@异名", hint: "文件名 ≠ 所在文件夹名（库里约定是「名字/名字.md」，对不上多半是放错了）" },
        ],
    },
    {
        label: "文章内容判断",
        items: [
            { label: "未完成", token: "@undone", hint: "status: undone" },
            { label: "内容过期需复核", token: "@过时", hint: "AI_freshness 是「部分可用 / 不可用」—— AI 判过时效，内容可能过时，得重新确认一遍" },
            { label: "空壳", token: "@空", hint: "正文几乎没有内容：token_count < 50（约 90 字以内，建了壳还没写）" },
        ],
    },
];

/* 扁平清单：测试、快捷键、外部引用都按这个看 */
const PRESETS = PRESET_GROUPS.reduce((all, g) => all.concat(g.items), []);

/* 按钮之间不再按「槽位」替换（见 applyPreset：点一下就把所有 @ 换掉），
 * 所以这里不需要 SLOT_PATTERNS —— 手打的多个 @ 一律 AND，交给用户自己决定。 */

/* frontmatter 的时间是 17 位 yyyyMMddHHmmssSSS 字符串（updated / AI_last_verified） */
function parseStamp(v) {
    const s = String(v == null ? "" : v).trim();
    if (!/^\d{14,17}$/.test(s)) return 0;
    const t = new Date(
        +s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8),
        +s.slice(8, 10) || 0, +s.slice(10, 12) || 0, +s.slice(12, 14) || 0
    ).getTime();
    return t > 0 ? t : 0;
}

function fmtDate(ms) {
    if (!ms) return "";
    const d = new Date(ms);
    if (isNaN(d.getTime())) return "";
    const p = (n) => (n < 10 ? "0" : "") + n;
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
}

/* AI_freshness 归一化成三档：可用 / 部分可用 / 不可用。
 * 2026-12-08 起库里是纯文本；旧笔记可能还留着「🟢 仍可用」这类带灯写法，一并兼容。
 * 注意「不可用」含子串「可用」，所以语义档必须先判，不能靠 includes。 */
function normalizeFreshness(v) {
    const s = String(v == null ? "" : v).trim();
    if (!s) return "";
    if (s === "不可用") return "old";
    if (s === "部分可用") return "stale";
    if (s === "可用") return "fresh";
    /* 旧格式兜底 */
    if (/🔴/.test(s) || /主体过时|高度过时|严重过时|不可用/.test(s)) return "old";
    if (/🟡/.test(s) || /部分过时|局部过时|部分可用/.test(s)) return "stale";
    if (/🟢/.test(s) || /仍可用|仍然可用|未过时/.test(s)) return "fresh";
    return "";
}

function numOf(v) {
    const n = Number(String(v == null ? "" : v).trim());
    return isFinite(n) ? n : 0;
}

/* ---------------- 新建笔记（吸收原「待完成工作台」的入口） ----------------
 * 库里的结构是「分类/文章名/文章名.md」，所以新笔记不能直接落在分类目录下，
 * 得自带一层同名目录，否则树里它会和别的笔记挤在同一层、压平规则也认不出来。 */

/* frontmatter 时间戳：17 位 yyyyMMddHHmmssSSS（和库内 created / updated 同格式） */
function stamp17(d) {
    const t = d || new Date();
    const p = (n, w) => String(n).padStart(w || 2, "0");
    return t.getFullYear() + p(t.getMonth() + 1) + p(t.getDate()) +
        p(t.getHours()) + p(t.getMinutes()) + p(t.getSeconds()) + p(t.getMilliseconds(), 3);
}

/* 文件名清洗：去掉路径分隔符与 Obsidian 链接里会出问题的字符，末尾的点和空格也去掉 */
function sanitizeNoteName(raw) {
    return String(raw == null ? "" : raw)
        .replace(/[\\/:*?"<>|#^[\]]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/[. ]+$/g, "")
        .slice(0, 80);
}

function newNotePath(folder, name) {
    const f = String(folder || "").replace(/^\/+|\/+$/g, "");
    const n = sanitizeNoteName(name);
    if (!n) return "";
    return (f ? f + "/" : "") + n + "/" + n + ".md";
}

/* 新建笔记的 frontmatter 模板：14 键。
 * 2026-12-09 起模板由 files-diy 自己维护（原 docs-template / metadata-ai 的「模板补全」职责）：
 * 4 个工作流键 + 10 个 AI 键。AI 键一律留空（YAML null），等 AI 生成逐个填；
 * 空值写成「键:」而不是「键: []」——空数组在 Obsidian 属性面板里显示成空白行、
 * List 编辑器里还容易点出多余项，标量空值最省事。
 * 不再写 created：库里时间口径统一用 updated（17 位时间戳），多一个 created 只会两边打架。 */
const NOTE_TEMPLATE_KEYS = [
    "status: undone",
    "visibility: unopen",
    "updated: {{timestamp}}",
    "token_count: 0",
    "AI_last_verified:",
    "AI_title:",
    "AI_tags:",
    "AI_freshness:",
    "AI_technical_depth:",
    "AI_freshness_note:",
    "AI_summary_short:",
    "AI_summary_long:",
    "AI_take:",
    "AI_qa:",
];

/* 换行用 CRLF —— 库里正文都是 CRLF，混进 LF 会让 diff 整篇变动。
 * 正文留空：不写「# 笔记名」。笔记名已经是文件名，正文再顶一个 H1 等于重复一行，
 * 而且用户自己排标题时还得先删掉它。 */
function newNoteContent(name, now) {
    const s = stamp17(now);
    const lines = NOTE_TEMPLATE_KEYS.map((l) => l.replace("{{timestamp}}", s));
    return ["---"].concat(lines, ["---", ""]).join("\r\n");
}

/* 用现成的 md 建笔记（「让 AI 建议目录」里选了附件时走这条）。
 * 规则：**已有的 frontmatter 一行不动**，只把缺的 14 键补在后面 ——
 * 文章可能是别的 AI 生成、带着自己的元数据，重排会白白毁掉它们。
 * token_count 按正文现算，不写死 0。 */
function buildImportedNote(raw, name, now, tokenOpts) {
    const src = String(raw == null ? "" : raw).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    const m = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(src);
    const head = m ? m[1] : "";
    const body = (m ? src.slice(m[0].length) : src).replace(/^\n+/, "");
    if (!String(body).trim()) return newNoteContent(name, now);
    const have = new Set();
    for (const line of head.split("\n")) {
        const k = /^([A-Za-z_][A-Za-z0-9_-]*)[ \t]*:/.exec(line);
        if (k) have.add(k[1]);
    }
    const s = stamp17(now);
    const tokens = estimateTokens(analyzeBody(body), tokenOpts || { unified: 0.55 });
    const add = [];
    for (const tpl of NOTE_TEMPLATE_KEYS) {
        const key = /^([A-Za-z_][A-Za-z0-9_-]*)/.exec(tpl)[1];
        if (have.has(key)) continue;
        if (key === "token_count") add.push("token_count: " + tokens);
        else add.push(tpl.replace("{{timestamp}}", s));
    }
    const merged = [head, add.join("\n")].filter((x) => String(x).trim()).join("\n");
    return ["---", merged, "---", "", body.replace(/\n+$/, ""), ""].join("\n").replace(/\n/g, "\r\n");
}

/* 元数据缺项（原 undone-workbench 的「完成清单」核心）：只查四件最影响检索的事 */
const META_FIELDS = ["AI_title", "AI_tags", "AI_technical_depth", "AI_summary_short"];

/* AI_title 值 → 标题列表。
 * 2026-12-09 起 AI_title 从 YAML 列表改成「《A》《B》《C》」单字符串（书名号做自然分隔，
 * 不再用数组，避免空数组在 Obsidian Properties 显示空白、List 编辑体验差等兼容性问题）。
 * 这里统一拆解，同时兼容迁移残留的数组写法与不带书名号的裸字符串。 */
function titleItems(v) {
    if (Array.isArray(v)) return v.map((s) => String(s == null ? "" : s).trim()).filter(Boolean);
    const s = String(v == null ? "" : v).trim();
    if (!s) return [];
    const m = [];
    const re = /《([^》]+)》/g;
    let x;
    while ((x = re.exec(s)) !== null) {
        const t = x[1].trim();
        if (t) m.push(t);
    }
    return m.length ? m : [s];
}

function missingMeta(item) {
    return META_FIELDS.filter((k) => {
        if (k === "AI_title") return !(item.titles && item.titles.length);
        if (k === "AI_tags") return !(item.tags && item.tags.length);
        if (k === "AI_technical_depth") return item.depth == null;
        if (k === "AI_summary_short") return !item.summary;
        return false;
    });
}

/* ---------------- 元数据格式校验（原 metadata-ai 的「格式巡检」并入） ----------------
 * 目的：把「老元数据管理插件」的职责收到这一个插件里——建模板、校验格式、算 token。
 * 纯本地、纯正则：不调用 AI、不写盘、不改数据，只报告。
 * 三档结论：
 *   missing 键根本不存在 / empty 键在但值是空 / fail 值不合规 / warn 值合规但超长
 * 超长单独一档（warn），因为「摘要写了 135 字」不等于「格式坏了」，
 * 混在一起会让用户以为数据大面积出错。 */

/* 14 键：4 个工作流键 + 10 个 AI 键，顺序与新建笔记模板一致 */
const FORMAT_KEYS = [
    "status", "visibility", "updated", "token_count",
    "AI_last_verified", "AI_title", "AI_tags", "AI_freshness", "AI_technical_depth",
    "AI_freshness_note", "AI_summary_short", "AI_summary_long", "AI_take", "AI_qa",
];

/* 值是数组时按「每项一行」拼成文本再校验 —— 和 metadata-ai 的「格式校验目标」一致：
 * AI_tags 是数组，其余都是标量（多行块标量按原样保留换行）。 */
function asFormatText(v) {
    if (v == null) return "";
    if (Array.isArray(v)) return v.map((x) => String(x == null ? "" : x).trim()).filter(Boolean).join("\n");
    return String(v);
}

function isBlankValue(v) {
    if (v == null) return true;
    if (Array.isArray(v)) return v.filter((x) => String(x == null ? "" : x).trim()).length === 0;
    return String(v).trim() === "";
}

/* check 返回空串 = 合规，返回文案 = 不合规；warn 只在合规时才看 */
const FORMAT_RULES = {
    status: {
        target: "done / undone",
        check: (t) => (/^(done|undone)$/.test(t) ? "" : "只能是 done 或 undone"),
    },
    visibility: {
        target: "open / unopen",
        check: (t) => (/^(open|unopen)$/.test(t) ? "" : "只能是 open 或 unopen"),
    },
    updated: {
        target: "17 位时间戳",
        check: (t) => (/^\d{17}$/.test(t) ? "" : "要 17 位 yyyyMMddHHmmssSSS"),
    },
    token_count: {
        target: "非负整数",
        check: (t) => (/^\d+$/.test(t) ? "" : "要非负整数"),
    },
    AI_last_verified: {
        target: "17 位时间戳",
        check: (t) => (/^\d{17}$/.test(t) ? "" : "要 17 位 yyyyMMddHHmmssSSS"),
    },
    AI_title: {
        target: "单行《A》《B》",
        /* 单行非空即可：不强制《》包裹，否则和用户自己的标题写法冲突，会系统性误报 */
        check: (t) => (t.indexOf("\n") < 0 ? "" : "必须单行，多个标题用《》相邻拼接"),
    },
    AI_tags: {
        target: "1~7 个标签",
        check: (t) => {
            const n = t ? t.split("\n").filter((x) => x.trim()).length : 0;
            if (n < 1) return "至少 1 个标签";
            if (n > 7) return "最多 7 个，现在 " + n + " 个";
            return "";
        },
    },
    AI_freshness: {
        target: "可用 / 部分可用 / 不可用",
        /* 「仍可用」是库里的历史写法，一并认；带 🟢🔴🟡 的一律算错（灯由面板自己画） */
        check: (t) => (/^(可用|部分可用|不可用|仍可用)$/.test(t) ? "" : "只能是 可用 / 部分可用 / 不可用，且不带灯"),
    },
    AI_technical_depth: {
        target: "0~100 的整数",
        check: (t) => (/^(100|[1-9]?\d)$/.test(t) ? "" : "要 0~100 的整数"),
    },
    AI_freshness_note: {
        target: "≤300 字",
        warn: (t) => (t.length > 300 ? "超过 300 字（" + t.length + "）" : ""),
    },
    AI_summary_short: {
        target: "≤100 字",
        warn: (t) => (t.length > 100 ? "超过 100 字（" + t.length + "）" : ""),
    },
    AI_summary_long: {
        target: "≤300 字",
        warn: (t) => (t.length > 300 ? "超过 300 字（" + t.length + "）" : ""),
    },
    AI_take: {
        target: "≤200 字",
        warn: (t) => (t.length > 200 ? "超过 200 字（" + t.length + "）" : ""),
    },
    AI_qa: {
        target: "专家: / 答:",
        /* 库里 745 篇都是「专家:\n问题\n\n答:\n回答」，不认 Q:/A: 那种写法 */
        check: (t) => (/^专家[:：]/.test(t) && /^答[:：]/m.test(t) ? "" : "结构要「专家: 问题」+ 一行「答: 回答」"),
    },
};

/* 14 键之外还认得这些：Obsidian 自带 / 已知的历史键。
 * 前四个是 Obsidian 自己的 frontmatter 字段；后两个是 char-count-updater 时期留下的，
 * 已经不清了，但备份里可能还有，报出来纯属噪音。 */
const KNOWN_EXTRA_KEYS = ["tags", "aliases", "cssclasses", "publish", "permalink", "created", "char_count"];

/* 编辑距离（带上限，超了直接返回 cap+1）：只用来看「这个键跟哪个已知键长得像」 */
function editDistance(a, b, cap) {
    const n = a.length, m = b.length;
    if (Math.abs(n - m) > cap) return cap + 1;
    let prev = new Array(m + 1);
    let cur = new Array(m + 1);
    for (let j = 0; j <= m; j++) prev[j] = j;
    for (let i = 1; i <= n; i++) {
        cur[0] = i;
        let best = cur[0];
        for (let j = 1; j <= m; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
            if (cur[j] < best) best = cur[j];
        }
        if (best > cap) return cap + 1;
        const t = prev; prev = cur; cur = t;
    }
    return prev[m];
}

/* 反向扫描 frontmatter：插件不认识的键。
 * 为什么必须有这个：正向只校验 14 个键，把 status 写成 statu 时，
 * 报告只会说「缺键 status」，永远不会告诉你多出来一个 statu；
 * 更糟的是「status: done + statu: undone」这种，正向检查完全通过，错误静默留着。
 * near = 最像的已知键（编辑距离 ≤2），用来提示「是不是拼错了」。 */
function unknownKeys(fm) {
    const src = fm || {};
    const known = FORMAT_KEYS.concat(KNOWN_EXTRA_KEYS);
    const knownLower = known.map((k) => k.toLowerCase());
    const out = [];
    for (const raw of Object.keys(src)) {
        const key = String(raw == null ? "" : raw).trim();
        if (!key || known.indexOf(key) >= 0) continue;
        const lower = key.toLowerCase();
        let near = known[knownLower.indexOf(lower)] || "";
        if (!near) {
            let best = "";
            let bestD = 3;                      // 3 = 「最多差两个字符」：再远就不像手误了
            for (let i = 0; i < knownLower.length; i++) {
                const d = editDistance(lower, knownLower[i], 2);
                if (d < bestD) { bestD = d; best = known[i]; }
            }
            near = best;
        }
        out.push({ key, near });
    }
    return out;
}

/* frontmatter 对象 -> { missing, empty, fail, warn, unknown } */
function formatIssues(fm) {
    const src = fm || {};
    const out = { missing: [], empty: [], fail: [], warn: [], unknown: unknownKeys(src) };
    for (const key of FORMAT_KEYS) {
        if (!Object.prototype.hasOwnProperty.call(src, key)) {
            out.missing.push(key);
            continue;
        }
        const raw = src[key];
        if (isBlankValue(raw)) {
            out.empty.push(key);
            continue;
        }
        const rule = FORMAT_RULES[key];
        if (!rule) continue;
        const text = asFormatText(raw);
        const why = rule.check ? rule.check(text) : "";
        if (why) {
            out.fail.push({ key, why });
            continue;
        }
        const warn = rule.warn ? rule.warn(text) : "";
        if (warn) out.warn.push({ key, why: warn });
    }
    return out;
}

/* 有没有「真问题」：缺键 / 空值 / 格式错都算，超长不算 */
function hasFormatProblem(issues) {
    if (!issues) return false;
    return !!(issues.missing.length || issues.empty.length || issues.fail.length);
}

/* ---------------- 名字格式校验（md 文件名 + 所在路径上的目录名，逐段） ----------------
 * 库里的约定是「分类/名字/名字.md」，博客 slug 又按路径算 md5，名字本身就是结构的一部分：
 * 空格会被 AI 目录建议/链接解析拆段，`#` 会被当标题锚点（3.2.8 踩过），`%` 会撞 URL 编码，
 * `[ ] | ^` 是 Obsidian 链接/表格语法保留字符，`< > : " \ / ? *` 是 Windows 非法字符。
 * 规则从严：以上一律算 fail，过长（>60 字符）算 warn。只报告 + 可筛，不改名
 * （改名会动正文里的相对链接和博客 URL，得人确认）。 */
const NAME_MAX_LEN = 60;
const NAME_RULES = [
    { re: /[\s\u00a0\u3000]/, why: "不能有空格 / 空白" },
    { re: /#/, why: "不能有 #（会被当成标题锚点）" },
    { re: /%/, why: "不能有 %（会被当成 URL 编码）" },
    { re: /[\[\]|^]/, why: "不能有 [ ] | ^（链接 / 表格语法保留字符）" },
    { re: /[<>:"\\/?*]/, why: "不能有 < > : \" \\ / ? *（Windows 非法字符）" },
];

/* 单个名字（不带路径、不带 .md）-> { fail: [...], warn: [...] } */
function nameIssues(raw) {
    const s = String(raw == null ? "" : raw);
    const out = { fail: [], warn: [] };
    if (!s) return out;
    for (const r of NAME_RULES) {
        if (r.re.test(s)) out.fail.push(r.why);
    }
    if (/^\./.test(s)) out.fail.push("不能以 . 开头（会被当隐藏文件）");
    if (/\.$/.test(s)) out.fail.push("不能以 . 结尾（Windows 不允许）");
    /* 长度按码点数，别让 emoji / 生僻字被算成两个字符 */
    const len = Array.from(s).length;
    if (len > NAME_MAX_LEN) out.warn.push("过长（" + len + " 字符，建议 ≤" + NAME_MAX_LEN + "）");
    return out;
}

/* 一篇笔记的库内路径逐段检查：每一层目录名 + md 文件名。
 * 白名单根目录本身是用户配置，不参与；files 是约定目录，跳过。
 * 返回的文案带「目录名「…」/ 笔记名「…」」前缀，直接用于 tooltip。 */
function pathNameIssues(rel, roots) {
    let scoped = String(rel == null ? "" : rel).replace(/\\/g, "/");
    const list = normalizeWhitelist(roots);
    let root = "";
    for (const r of list) {
        if ((scoped === r || scoped.indexOf(r + "/") === 0) && r.length > root.length) root = r;
    }
    if (root) scoped = scoped === root ? "" : scoped.slice(root.length + 1);
    const segs = scoped.split("/").filter(Boolean);
    const out = { fail: [], warn: [] };
    for (let i = 0; i < segs.length; i++) {
        const last = i === segs.length - 1;
        const seg = last ? segs[i].replace(/\.md$/i, "") : segs[i];
        if (!seg || seg === "files") continue;
        const kind = last ? "笔记名" : "目录名";
        const r = nameIssues(seg);
        for (const why of r.fail) out.fail.push(kind + "「" + seg + "」" + why);
        for (const why of r.warn) out.warn.push(kind + "「" + seg + "」" + why);
    }
    return out;
}

/* ---------------- Token 统计（原 char-count-updater 并入） ----------------
 * 口径与原插件逐字一致，避免存量值跳变：
 *   正文 = 去掉 frontmatter 后 replace(/\r\n/g, "\n")，再逐码点数字符；
 *   统一倍率 = 字符数 × 0.55；中英分拆 = 汉字 × 0.5 + 其余 × 0.25。 */

function isHanCodePoint(cp) {
    return (cp >= 0x3400 && cp <= 0x4dbf) ||
        (cp >= 0x4e00 && cp <= 0x9fff) ||
        (cp >= 0xf900 && cp <= 0xfaff) ||
        (cp >= 0x20000 && cp <= 0x2ebef) ||
        (cp >= 0x2f800 && cp <= 0x2fa1f) ||
        (cp >= 0x30000 && cp <= 0x323af);
}

/* 拆出 frontmatter 与正文（正文按原插件口径把 CRLF 折成 LF） */
function splitFrontmatter(content) {
    const text = String(content == null ? "" : content);
    const bom = text.charCodeAt(0) === 0xfeff ? 1 : 0;
    const source = text.slice(bom);
    const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(source);
    if (!m) return { head: "", body: source.replace(/\r\n/g, "\n"), hasFrontmatter: false };
    return { head: m[1], body: source.slice(m[0].length).replace(/\r\n/g, "\n"), hasFrontmatter: true };
}

function analyzeBody(body) {
    let charCount = 0;
    let chineseCount = 0;
    for (const ch of String(body == null ? "" : body)) {
        charCount += 1;
        if (isHanCodePoint(ch.codePointAt(0))) chineseCount += 1;
    }
    return { charCount, chineseCount, englishCount: charCount - chineseCount };
}

function estimateTokens(stats, opts) {
    const o = opts || {};
    if (o.split) {
        const cn = Number(o.cn) || 0;
        const en = Number(o.en) || 0;
        return Math.round(stats.chineseCount * cn + stats.englishCount * en);
    }
    return Math.round(stats.charCount * (Number(o.unified) || 0));
}

/* 从正文直接算出 token_count（测试与「重算全库」共用） */
function tokenCountOfContent(content, opts) {
    const parts = splitFrontmatter(content);
    return estimateTokens(analyzeBody(parts.body), opts);
}
/* 排序器：query 里写 ~深度 / ~篇幅 / ~时间 / ~名称 时覆盖相关度排序 */
const SORTERS = {
    depth: (a, b) => (b.item.depth || 0) - (a.item.depth || 0) || (b.item.tokens || 0) - (a.item.tokens || 0),
    size: (a, b) => (b.item.tokens || 0) - (a.item.tokens || 0) || (a.item.name < b.item.name ? -1 : 1),
    recent: (a, b) => (b.item.updated || 0) - (a.item.updated || 0),
    name: (a, b) => a.item.name.localeCompare(b.item.name, "zh"),
};

class FilesDiyIndex {
    constructor(plugin) {
        this.plugin = plugin;
        this.items = [];
        this.byPath = new Map();
        this.built = false;
        this.needsRebuild = true;
    }

    get app() { return this.plugin.app; }
    /* 白名单目录（相对库根，已去掉首尾斜杠）。空数组 = 管全库。 */
    get roots() { return normalizeWhitelist(this.plugin.settings.whitelist); }

    markDirty() {
        this.needsRebuild = true;
        this.treeData = null;
    }

    build() {
        const app = this.app;
        const roots = this.roots;
        const files = app.vault.getMarkdownFiles();
        const items = [];
        /* 多白名单：命中任意一个目录即可。rel 一律用「相对库根的完整路径」，
         * 这样几个白名单目录天然共存，新建/打开也直接拿真实路径，不用再拼前缀。 */
        for (const file of files) {
            if (!pathInWhitelist(file.path, roots)) continue;
            const rel = file.path;
            const fm = (app.metadataCache.getFileCache(file) || {}).frontmatter || {};
            const name = file.basename;
            const { py, index } = buildPy(name);
            /* AI_title 2026-12-09 起是「《A》《B》《C》」单字符串（书名号自然分隔），
             * titleItems 拆出每个书名号内容；title = 主标题（第一个），titles 全留着给搜索和悬停用。 */
            const titles = titleItems(fm.AI_title);
            const title = titles[0] || "";
            const tags = Array.isArray(fm.AI_tags) ? fm.AI_tags.map(String) : (fm.tags ? String(fm.tags).split(/[,\s]+/).filter(Boolean) : []);
            const status = String(fm.status || "").replace(/^[🟢🔴🟡⚪]\s*/u, "").trim().toLowerCase();
            const vis = String(fm.visibility || "").replace(/^[🟢🔴🟡⚪]\s*/u, "").trim().toLowerCase();
            const mtime = (file.stat && file.stat.mtime) || 0;
            const depthRaw = String(fm.AI_technical_depth == null ? "" : fm.AI_technical_depth).trim();
            /* 所在文件夹名：库里约定「名字/名字.md」，两者对不上多半是拖错了地方。 */
            const dirRel = rel.indexOf("/") >= 0 ? rel.slice(0, rel.lastIndexOf("/")) : "";
            const dirName = dirRel ? dirRel.slice(dirRel.lastIndexOf("/") + 1) : "";
            const item = {
                file,
                name,
                nameLower: name.toLowerCase(),
                path: file.path,
                rel,
                dirRel,
                dirName,
                title,
                titles,
                titleLower: String(titles.join(" ") || "").toLowerCase(),
                tags,
                tagsLower: tags.map((t) => String(t).toLowerCase()),
                /* 进度：done / undone */
                status: DONE_KEYS.indexOf(status) >= 0 ? status : "",
                /* 公开性：open / unopen —— 独立维度，不能从 status 推 */
                visibility: VIS_KEYS.indexOf(vis) >= 0 ? vis : "",
                /* AI 判定的时效三档 */
                freshness: normalizeFreshness(fm.AI_freshness),
                freshNote: String(fm.AI_freshness_note || "").replace(/^\|-\s*/, "").trim(),
                depth: depthRaw === "" ? null : numOf(depthRaw),
                tokens: numOf(fm.token_count),
                verified: parseStamp(fm.AI_last_verified),
                /* updated 是笔记自己的更新时间戳，比文件 mtime 更能反映「内容何时改过」 */
                updated: parseStamp(fm.updated) || mtime,
                summary: fm.AI_summary_short || "",
                mtime,
                py,
                pyIndex: index,
            };
            item.missing = missingMeta(item);
            /* 14 键格式体检（纯本地正则）：@格式 / @缺键 两个筛选与「格式校验」报告共用这一份结果，
             * 面板和报告永远不会各说各话。 */
            item.format = formatIssues(fm);
            item.formatBad = hasFormatProblem(item.format);
            /* 名字格式：md 文件名 + 所在路径每一层目录名（白名单根不查），与元数据校验分开装 */
            item.nameIssues = pathNameIssues(rel, roots);
            item.nameBad = !!(item.nameIssues.fail.length || item.nameIssues.warn.length);
            items.push(item);
        }
        this.items = items;
        this.byPath = new Map(items.map((it) => [it.path, it]));
        this.built = true;
        this.needsRebuild = false;
        this.treeData = null;
        return this;
    }

    ensure() {
        if (!this.built || this.needsRebuild) this.build();
        return this;
    }

    /* 白名单里「真实存在」的目录（相对库根的完整路径）。
     * 只用来补树上那些没有笔记的空目录；files 与任何 .. / . 段一律跳过。
     * 真实库走 `vault.getAllLoadedFiles()`；离线 harness 没有这个接口时用
     * FakeFolder 兜底；两者都没有就当「没有空目录」，不让整棵树挂掉。 */
    scanFolders() {
        const out = [];
        const roots = this.roots;
        const vault = this.app && this.app.vault;
        const all = vault && typeof vault.getAllLoadedFiles === "function" ? vault.getAllLoadedFiles() : [];
        const take = (p, isDir) => {
            const s = String(p || "").replace(/^\/+|\/+$/g, "");
            if (!s || !isDir) return;
            if (!pathInWhitelist(s, roots)) return;
            if (s.split("/").indexOf("files") >= 0) return;
            out.push(s);
        };
        for (const f of all || []) {
            if (!f || !f.path) continue;
            take(f.path, !f.extension && (f.children !== undefined || f._dir === true || f.type === "folder"));
        }
        /* 白名单根本身也可能还没在索引里出现（一个笔记都没有的库），补一层 */
        if (!out.length) for (const r of roots) out.push(r);
        return out;
    }

    /* 「最近打开」的 path -> 时间戳。这不是笔记里的数据，是面板自己的使用记录，
     * 所以不进 build()、不参与 markDirty —— 点开一篇不该让整棵索引重建。
     * 只有 40 条，每次查询现做一张 Map，比维护缓存和失效逻辑便宜。 */
    recentMap() {
        const out = new Map();
        const list = this.plugin.settings.recentNotes;
        if (!Array.isArray(list)) return out;
        for (const r of list) {
            if (r && r.path && !out.has(r.path)) out.set(r.path, Number(r.t) || 0);
        }
        return out;
    }

    /* 查询串 -> { text, dirs, tags, states, vis, flags, sort }
     *
     *   /分类   #标签
     *   @done @undone             进度
     *   @open @unopen             公开性（@private / @pub 同义）
     *   @过时 @旧 @新              时效（AI_freshness 三档）
     *   @深 @深50                  技术深度 >= 50（裸 @深 默认 40，p75 是 43）
     *   @长 @长2000                篇幅（token_count，裸 @长 默认 1500，p75 是 1799）
     *   @空 @短                    空壳（<50 字，新建后没动过的壳）/ 短文（<800 字）
     *   @异名 @同名                 文件名 vs 所在文件夹名（库里约定「名字/名字.md」）
     *   @名字 @文件名 @badname       md 文件名 / 所在目录名不合规（空格、保留字符、过长）
     *   @未知键 @键名错误            frontmatter 里有插件不认的键（拼错、外来模板）
     *   @最近                      面板里最近点开过的（本地记录，最多 40 篇，按打开时间倒序）
     *   ~深度 ~篇幅 ~时间 ~名称      覆盖相关度排序
     *
     * 多个条件之间是 AND，可与文本 token 混用。 */
    parseQuery(q) {
        const out = { text: [], dirs: [], tags: [], states: [], vis: [], flags: [], sort: null };
        const parts = String(q || "").trim().split(/\s+/).filter(Boolean);
        for (const p of parts) {
            if (p.startsWith("/") && p.length > 1) { out.dirs.push(p.slice(1).toLowerCase()); continue; }
            if (p.startsWith("#") && p.length > 1) { out.tags.push(p.slice(1).toLowerCase()); continue; }
            if (p.startsWith("~") && p.length > 1) {
                const v = p.slice(1).toLowerCase();
                if (v === "深度" || v === "depth") out.sort = "depth";
                else if (v === "篇幅" || v === "size" || v === "len") out.sort = "size";
                else if (v === "时间" || v === "recent" || v === "updated") out.sort = "recent";
                else if (v === "名称" || v === "name") out.sort = "name";
                continue;
            }
            if (p.startsWith("@") && p.length > 1) {
                const v = p.slice(1).toLowerCase();
                let m;
                if (DONE_KEYS.indexOf(v) >= 0) { out.states.push(v); continue; }
                if (v === "todo" || v === "pending" || v === "un") { out.states.push("undone"); continue; }
                if (v === "ok" || v === "finish") { out.states.push("done"); continue; }
                if (VIS_KEYS.indexOf(v) >= 0) { out.vis.push(v); continue; }
                if (v === "private" || v === "priv") { out.vis.push("unopen"); continue; }
                if (v === "public" || v === "pub") { out.vis.push("open"); continue; }
                if (v === "过时" || v === "stale") { out.flags.push({ type: "fresh", any: ["stale", "old"] }); continue; }
                if (v === "旧" || v === "old") { out.flags.push({ type: "fresh", any: ["old"] }); continue; }
                if (v === "新" || v === "fresh" || v === "可用") { out.flags.push({ type: "fresh", any: ["fresh"] }); continue; }
                if (v === "部分可用" || v === "part") { out.flags.push({ type: "fresh", any: ["stale"] }); continue; }
                if (v === "不可用" || v === "unusable") { out.flags.push({ type: "fresh", any: ["old"] }); continue; }
                /* 元数据是否齐全：原来只有「待完成工作台」会告诉你差哪几项，现在一个条件就筛出来 */
                if (v === "缺元" || v === "缺元数据" || v === "缺" || v === "nometa") { out.flags.push({ type: "missing" }); continue; }
                if (v === "全元" || v === "元数据齐全" || v === "hasmeta") { out.flags.push({ type: "complete" }); continue; }
                /* 14 键体检：@格式 = 有真格式错（不含「写太长」这种警告）；
                 * @缺键 = 键不存在或值为空（模板没补齐的笔记） */
                if (v === "格式" || v === "格式错" || v === "badformat" || v === "违规") { out.flags.push({ type: "badformat" }); continue; }
                if (v === "缺键" || v === "缺字段" || v === "nokey") { out.flags.push({ type: "nokey" }); continue; }
                /* 键名写错（statu / visibilit / AI_tile）：正向校验只能报「缺了某某」，
                 * 这个条件反过来查「多出来什么」，两者互补 */
                if (v === "未知键" || v === "键名错误" || v === "键名" || v === "错键" ||
                    v === "unknown" || v === "badkey") { out.flags.push({ type: "unknownkey" }); continue; }
                if (v === "空" || v === "empty" || v === "stub") { out.flags.push({ type: "size", max: 50 }); continue; }
                if (v === "短" || v === "short") { out.flags.push({ type: "size", max: 800 }); continue; }
                /* 结构体检：文件名与所在文件夹名一致（库里约定「名字/名字.md」） */
                if (v === "异名" || v === "名不符" || v === "nomatch" || v === "mismatch") { out.flags.push({ type: "namesplit" }); continue; }
                if (v === "同名" || v === "match") { out.flags.push({ type: "namesame" }); continue; }
                /* 名字格式：md 文件名 / 所在目录名里有空格、保留字符，或过长 */
                if (v === "名字" || v === "名字格式" || v === "文件名" || v === "目录名" ||
                    v === "命名" || v === "badname") { out.flags.push({ type: "badname" }); continue; }
                /* 使用记录（不是笔记内容）：面板里最近点开过的，最多 40 篇 */
                if (v === "最近" || v === "最近打开" || v === "recentopen" || v === "seen") {
                    out.flags.push({ type: "recentopen" }); continue;
                }
                if ((m = /^(?:深|deep)(\d+)$/.exec(v))) { out.flags.push({ type: "depth", min: +m[1] }); continue; }
                if (v === "深" || v === "deep") { out.flags.push({ type: "depth", min: 40 }); continue; }
                if ((m = /^(?:长|long)(\d+)$/.exec(v))) { out.flags.push({ type: "size", min: +m[1] }); continue; }
                if (v === "长" || v === "long") { out.flags.push({ type: "size", min: 1500 }); continue; }
                /* 空目录：一篇笔记都没有（连空子目录也没有）—— 建完还没往里写东西的壳 */
                if (v === "空目录" || v === "空文件夹" || v === "emptydir") { out.flags.push({ type: "blank" }); continue; }
            }
            out.text.push(p.toLowerCase());
        }
        return out;
    }

    /* 数值 / 时效类过滤（放在循环外，避免每个 item 重复解析 query） */
    matchFlags(item, flags, recentAt) {
        for (const f of flags) {
            if (f.type === "fresh") {
                if (!item.freshness || f.any.indexOf(item.freshness) < 0) return false;
            } else if (f.type === "missing") {
                if (!item.missing || !item.missing.length) return false;
            } else if (f.type === "complete") {
                if (item.missing && item.missing.length) return false;
            } else if (f.type === "badformat") {
                if (!item.format || !item.format.fail.length) return false;
            } else if (f.type === "nokey") {
                if (!item.format || !(item.format.missing.length || item.format.empty.length)) return false;
            } else if (f.type === "unknownkey") {
                if (!item.format || !(item.format.unknown && item.format.unknown.length)) return false;
            } else if (f.type === "depth") {
                if (item.depth == null || item.depth < f.min) return false;
            } else if (f.type === "size") {
                if (f.min != null && item.tokens < f.min) return false;
                if (f.max != null && item.tokens > f.max) return false;
            } else if (f.type === "namesplit") {
                if (item.dirName && item.dirName === item.name) return false;
            } else if (f.type === "namesame") {
                if (!item.dirName || item.dirName !== item.name) return false;
            } else if (f.type === "badname") {
                /* 名字格式：fail（空格/保留字符/点）与 warn（过长）都算命中 */
                if (!item.nameIssues || !(item.nameIssues.fail.length || item.nameIssues.warn.length)) return false;
            } else if (f.type === "blank") {
                /* 空目录：一个节点都没有（连空子目录都没有）。不写这一档的话
                 * text 里那句「空」会把「空目录」当成普通搜索词，@同名 会顺到它。 */
                if (!item.blank) return false;
            } else if (f.type === "recentopen") {
                /* 只在「面板里点开过、且还在记录里」的笔记 */
                if (!recentAt || !recentAt.has(item.path)) return false;
            }
        }
        return true;
    }

    /* 单个文本 token 打分，返回 {score, charPos} 或 null
     * 关键：命中长度占标题长度的比例（覆盖率）参与计分，
     * 否则「长标题里恰好含这三个字」会挤掉「短标题就是这三个字」。 */
    scoreToken(item, token) {
        let best = 0;
        let charPos = [];
        const nameLen = Math.max(1, item.nameLower.length);
        const cover = Math.min(1, token.length / nameLen);

        if (item.nameLower === token) return { score: 1000, charPos: null };
        if (item.nameLower.startsWith(token)) {
            best = 900 + cover * 100;
            charPos = [];
            for (let i = 0; i < token.length; i++) charPos.push(i);
        } else {
            const at = item.nameLower.indexOf(token);
            if (at >= 0) {
                best = 700 - at * 2 + cover * 300;
                for (let i = 0; i < token.length; i++) charPos.push(at + i);
            }
        }

        if (this.plugin.settings.pinyinEnabled && item.py) {
            // 中文 token 也转成首字母再走一遍：输「反代」能命中「反向代理」（字不相邻，纯子串匹配找不到）
            let pyToken = token;
            let pyDiscount = 1;
            if (CJK_RE.test(token)) {
                let s = "";
                for (const ch of token) {
                    if (CJK_RE.test(ch)) {
                        const l = PINYIN_MAP ? PINYIN_MAP.get(ch) : null;
                        if (l) s += l.toLowerCase();
                    } else if (ALNUM_RE.test(ch)) s += ch.toLowerCase();
                }
                pyToken = s || null;
                // 同音匹配只是补充：字面精确命中必须永远排在它前面
                pyDiscount = 0.8;
            }
            const pyLen = Math.max(1, item.py.length);
            const pyCover = pyToken ? Math.min(1, pyToken.length / pyLen) : 0;
            if (pyToken && item.py === pyToken) {
                const sc = 990 * pyDiscount;
                if (sc > best) { best = sc; charPos = positionsToChars(item, [...Array(item.py.length).keys()]); }
            } else if (pyToken) {
                const pyAt = item.py.indexOf(pyToken);
                if (pyAt === 0) {
                    const sc = (900 + pyCover * 100) * pyDiscount;
                    if (sc > best) { best = sc; charPos = positionsToChars(item, [...Array(pyToken.length).keys()]); }
                } else if (pyAt > 0) {
                    // 连续首字母命中 —— 中文标题最常见的输入方式，必须压过散落的子序列
                    const sc = (780 - pyAt * 2 + pyCover * 100) * pyDiscount;
                    if (sc > best) {
                        best = sc;
                        charPos = positionsToChars(item, [...Array(pyToken.length).keys()].map((i) => i + pyAt));
                    }
                } else if (pyToken.length >= 2) {
                    // 子序列兜底（漏打字母时仍能找到），封顶在主命中档之下，防止散落匹配抢位
                    const f = fuzzy(item.py, pyToken);
                    if (f) {
                        const sc = Math.min(700, 320 + f.score) * pyDiscount;
                        if (sc > best) { best = sc; charPos = positionsToChars(item, f.positions); }
                    }
                }
            }
        }

        if (item.titleLower && item.titleLower.indexOf(token) >= 0) {
            const sc = (item.titleLower.startsWith(token) ? 600 : 480) + cover * 100;
            if (sc > best) { best = sc; charPos = []; }
        }
        for (const t of item.tagsLower) {
            if (t.indexOf(token) >= 0) {
                if (best < 320) { best = 320; charPos = []; }
                break;
            }
        }
        if (item.dirRel && item.dirRel.toLowerCase().indexOf(token) >= 0) {
            if (best < 150) { best = 150; charPos = []; }
        }
        return best > 0 ? { score: best, charPos } : null;
    }

    /* 一次给出全部命中：筛选要的是「这批文章散在哪些目录」，
     * 截断会让目录计数失真（未完成 77 篇、可用 650 篇，任何固定上限都不对）。 */
    search(query) {
        this.ensure();
        const parsed = this.parseQuery(query);
        const hasText = parsed.text.length > 0;
        const hasFilter = parsed.dirs.length || parsed.tags.length || parsed.states.length ||
            parsed.vis.length || parsed.flags.length;
        if (!hasText && !hasFilter) return [];

        const recentAt = this.recentMap();
        const results = [];
        for (const item of this.items) {
            if (parsed.states.length && parsed.states.indexOf(item.status) < 0) continue;
            if (parsed.vis.length && parsed.vis.indexOf(item.visibility) < 0) continue;
            if (!this.matchFlags(item, parsed.flags, recentAt)) continue;
            if (parsed.dirs.length) {
                const d = item.dirRel.toLowerCase();
                if (!parsed.dirs.every((x) => d.indexOf(x) >= 0)) continue;
            }
            if (parsed.tags.length) {
                const joined = item.tagsLower.join(" ");
                if (!parsed.tags.every((x) => joined.indexOf(x) >= 0)) continue;
            }
            let total = 0;
            let ok = true;
            let charPos = [];
            for (const tok of parsed.text) {
                const r = this.scoreToken(item, tok);
                if (!r) { ok = false; break; }
                total += r.score;
                if (r.charPos && r.charPos.length) charPos = charPos.length ? charPos : r.charPos;
            }
            if (!ok) continue;
            // 未完成 / 近期编辑的微调（只到 5 分，绝不参与决定主命中档的胜负）
            if (this.plugin.settings.markUndone && item.status === "undone") total += 5;
            if (!parsed.sort && Date.now() - item.mtime < 30 * 86400000) total += 5;
            results.push({ item, score: total, charPos });
        }
        const sorter = SORTERS[parsed.sort];
        const wantsRecent = parsed.flags.some((f) => f.type === "recentopen");
        if (sorter) results.sort(sorter);
        else if (wantsRecent) {
            /* 筛「最近打开」而没写 ~ 排序时，按打开时间倒序 —— 刚看过的在最前，
             * 否则它只是一堆零散的命中，看不出「最近」在哪。 */
            results.sort((a, b) => (recentAt.get(b.item.path) || 0) - (recentAt.get(a.item.path) || 0)
                || (b.item.updated - a.item.updated));
        }
        else results.sort((a, b) => (b.score - a.score) || (b.item.updated - a.item.updated));
        return results;
    }

    /* ---------------- 目录树（面板用） ----------------
     * 目标：只看见「分类 -> 文章」两层，看不见 files、看不见附件。
     * 关键一步是压平：库里每篇都是 `文章名/文章名.md` + 同级 files/，
     * 只过滤附件的话树上每篇还多套一层同名目录，和原文件树一样啰嗦。 */
    tree() {
        this.ensure();
        if (this.treeData) return this.treeData;

        const coll = new Intl.Collator("zh-Hans-CN", { numeric: true, sensitivity: "base" });
        const root = { type: "folder", name: "", relPath: "", children: [], parent: null, depth: 0 };
        const folders = new Map([["", root]]);

        const folderOf = (relPath) => {
            if (folders.has(relPath)) return folders.get(relPath);
            const cut = relPath.lastIndexOf("/");
            const parent = folderOf(cut < 0 ? "" : relPath.slice(0, cut));
            const node = {
                type: "folder",
                name: cut < 0 ? relPath : relPath.slice(cut + 1),
                relPath,
                children: [],
                parent,
                depth: 0,
            };
            parent.children.push(node);
            folders.set(relPath, node);
            return node;
        };

        for (const item of this.items) {
            const cut = item.rel.lastIndexOf("/");
            const folder = folderOf(cut < 0 ? "" : item.rel.slice(0, cut));
            folder.children.push({
                type: "note",
                name: item.name,
                relPath: item.rel.slice(0, cut < 0 ? 0 : cut),
                item,
                parent: folder,
                depth: 0,
            });
        }

        /* 一篇笔记都没有的目录也要露出来 —— 刚「创建文件夹」之后它是个空壳，
         * 如果树上不显示，人就以为没建成功。做法：把白名单里的真目录补进来
         * （笔记所在的目录上面各层本来就已经在了，这里只新增「不在索引里」的那些）。
         * files 是附件仓，永远不露。 */
        for (const p of this.scanFolders()) folderOf(p);

        // 压平：目录里只有一篇同名笔记 -> 直接变成笔记节点
        const flatten = (node) => {
            node.children = node.children.map((c) => (c.type === "folder" ? flatten(c) : c));
            if (node.relPath && node.children.length === 1) {
                const only = node.children[0];
                if (only.type === "note" && only.name === node.name) {
                    only.parent = node.parent;
                    return only;
                }
            }
            return node;
        };
        root.children = root.children.map((c) => (c.type === "folder" ? flatten(c) : c));

        /* 只有一个白名单目录时，不把这一层容器显示出来：白名单只是「索引边界」，
         * 面板里应该直接看到分类，和以前的「搜索范围」体验一致。多个白名单才保留
         * 各自的目录名作为区分。注意 relPath 仍是含前缀的真实路径，不影响打开/新建。 */
        const roots = this.roots;
        if (roots.length === 1 && root.children.length === 1) {
            const only = root.children[0];
            if (only.type === "folder" && only.relPath === roots[0]) {
                for (const c of only.children) c.parent = root;
                root.children = only.children;
            }
        }

        // 深度重算 + 笔记总数（压平后原来的深度的都变了）
        const fix = (node, depth) => {
            node.depth = depth;
            if (node.type === "note") { node.total = 1; return 1; }
            let n = 0;
            for (const c of node.children) n += fix(c, depth + 1);
            node.total = n;
            return n;
        };
        fix(root, 0);

        const sortRec = (node) => {
            if (!node.children.length) return;
            node.children.sort((a, b) => {
                if (a.type !== b.type) return a.type === "folder" ? -1 : 1;
                return coll.compare(a.name, b.name);
            });
            for (const c of node.children) if (c.type === "folder") sortRec(c);
        };
        sortRec(root);

        this.treeData = root;
        return root;
    }
}

/* ---------------- AI 建议目录：拼一段「结构 + 提示词」的文本 ----------------
 * 插件**不联网、不持 Key、不调模型**。这里只做两件纯文本的事：
 *   1. 把白名单里的目录树 + 一段固定提示词拼成可复制的文本，用户自己贴到网页版 AI；
 *   2. 把 AI 回的「路径: …」解析成目标目录，直接喂给 openNewBar() 新建。
 * 这样「让 AI 帮我分类」不必把插件接进任何 AI 服务。
 */
function dirTreeInfo(index, opts) {
    const o = opts || {};
    const withNotes = o.withNotes !== false;
    const roots = index.roots;
    const root = roots.length === 1 ? roots[0] : "";
    const rootLabel = root || "（库根）";
    const lines = [];
    let folders = 0;
    let notes = 0;
    const walk = (node, depth) => {
        for (const c of node.children) {
            if (c.type === "folder") {
                folders += 1;
                let line = "  ".repeat(depth) + c.name + "/";
                if (typeof c.total === "number" && c.total > 0) line += " (" + c.total + " 篇)";
                lines.push(line);
                walk(c, depth + 1);
            } else {
                notes += 1;
                if (withNotes) lines.push("  ".repeat(depth) + "- " + c.name);
            }
        }
    };
    walk(index.tree(), 1);
    return { text: lines.join("\n"), lines, folders, notes, root, rootLabel, withNotes };
}

/* 拼完整文本：说明/规则 → 目录结构 → 输出格式（放最后一行最容易照做）。 */
function buildDirPrompt(index, opts) {
    const t = dirTreeInfo(index, opts);
    const tmpl = t.root ? t.root + "/分类/子目录" : "分类/子目录";
    const parts = [
        "你是我的 Obsidian 笔记库归档助手。我先给你库里真实的目录结构，随后会发一篇我已经写好的 Markdown 文章，" +
        "请你判断它最适合归到哪个**分类目录**。我拿到路径后会在那个目录下新建「文章名/文章名.md」，" +
        "所以请给我**目录**，不要给文件路径。",
        "",
        "【规则】",
        "1. 目录名必须**一字不差**照抄结构里的写法：下划线、大小写、中文与数字的紧挨关系，一个字符都不要增删。" +
        "结构里写的是 `01运维_0网络/ (127 篇)`，就只能写 `01运维_0网络`，绝对不许补空格写成 `01 运维_0 网络`。" +
        "这一点最容易错，请逐字符核对。",
        "2. 路径只用 `/` 连接，`/` 两边不加空格；不加引号、不加反引号、不带 .md、不要行尾注释。",
        "3. 只能从下面已存在的目录里选。确实没有合适的，才允许新建，且最多新建 1 层，命名风格必须和同级目录一致。",
        "4. 选最具体的那个目录，不要图省事塞进大类。判断依据：目录里已有文章的题材、目录名本身的意思。",
        "5. 不要建议放进根目录；也不要建议放进「里面只有一篇文章」的目录。",
        "6. 拿不准时选上一级更稳妥的目录，并在理由里说明。",
        "7. 输出格式里的 `<分类>/<子目录>` 只是占位示意，不要原样抄。",
        "",
        "【目录结构】",
        "缩进 2 个空格 = 下一级；`名字/ (N 篇)` 是分类目录，N 是该目录下的文章总数；`- 标题` 是该目录里已有的文章。",
        "根目录：" + t.rootLabel,
        "",
        t.text || "（空）",
        "",
        "【输出格式】只输出下面两行，不要前言、不要解释、不要代码块：",
        "",
        "路径: " + tmpl,
        "理由: 一句话说明（20 字以内）",
        "",
        "写完路径后，请在心里逐级核对一次：每一级都必须在上面结构里出现过（新建的那一层除外），" +
        "并且字符完全一致。核对不通过就重新选，不要把核对过程输出出来。",
    ];
    const text = parts.join("\n");
    return { text, chars: text.length, tree: t.text, folders: t.folders, notes: t.notes, root: t.root };
}

/* 从 AI 的整段回答里抠出目标目录。
 * 认「路径: / 完整路径：/ 目标目录:」这类标签，也认裸路径行；去掉 markdown 装饰、
 * 反引号、结尾 .md。返回 { path, rel, isFile, existedHint }：
 *   path = 相对库根的完整目录（能直接给 openNewBar），rel = 去掉白名单前缀给人看的。 */
function parseSuggestedDir(text, roots) {
    const list = normalizeWhitelist(roots);
    const root = list.length === 1 ? list[0] : "";
    /* 先把加粗标记整段去掉：AI 常写「**路径**：xxx」，标签和冒号之间会夹着 `**`，
     * 带着它连「路径:」都匹配不上，只剩兜底分支把整行当路径存下来。 */
    const src = String(text == null ? "" : text).replace(/\*\*/g, "");
    const clean = (v) => String(v == null ? "" : v)
        .replace(/^[\s`>*·•\-–—]+/, "")          // 列表符 / 引用符 / 代码标记
        /* 行尾注释只在前面有空格时才剥：目录名本身可能带括号（`名字(2)`、`pkg-config(旧)`），
         * 无脑剥会把真目录名改坏。 */
        .replace(/\s+(←|<-|（.*?）|\(.*?\))\s*$/, "")
        .replace(/[\s`'"“”‘’*]+$/, "")
        .replace(/[。；;,，、]+$/, "")
        .replace(/[\\/]+$/, "")
        .trim();
    const lines = src.split(/\r?\n/);
    let picked = "";
    const labelled = /(?:完整路径|目标路径|目标目录|新路径|目录|路径|path|folder)\s*[:：]\s*(.+)$/i;
    for (const line of lines) {
        const m = labelled.exec(line);
        if (!m) continue;
        const v = clean(m[1]);
        if (v) { picked = v; break; }
    }
    if (!picked) {
        /* 没写标签：取第一条「像目录路径」的行（含 / 或 \，且不是句子里随手提的） */
        for (const line of lines) {
            const v = clean(line);
            if (!v) continue;
            if (v.indexOf("/") < 0 && v.indexOf("\\") < 0) continue;
            if (v.length > 160) continue;
            picked = v;
            break;
        }
    }
    if (!picked) return { path: "", rel: "", isFile: false, raw: "" };
    let p = picked.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/{2,}/g, "/");
    /* 逐段 trim：AI 很爱写「网络 / 网卡知识」，斜杠两边带空格。
     * 不修的话目录名会变成「网络 」「 网卡知识」—— Windows 根本不允许目录名以空格结尾，
     * createFolder 直接抛错，表现就是「点了新建笔记什么也没发生」。 */
    p = p.split("/").map((seg) => seg.trim()).filter(Boolean).join("/");
    /* AI 有时会把要写的文件路径给出来（…/文章名.md），这种取它所在目录 */
    let isFile = false;
    if (/\.md$/i.test(p)) {
        isFile = true;
        const cut = p.lastIndexOf("/");
        p = cut < 0 ? "" : p.slice(0, cut);
    }
    if (root && p.indexOf(root + "/") !== 0 && p !== root) p = p ? root + "/" + p : root;
    if (root && p === root) return { path: "", rel: "", isFile, raw: picked };
    const rel = root && p.indexOf(root + "/") === 0 ? p.slice(root.length + 1) : p;
    return { path: p, rel, isFile, raw: picked };
}

/* 把 AI 写的目录「对回库里真有的写法」。
 * 模型特别爱按语义往里加空格：库里是 `01运维_0网络`，它写成 `01 运维_0 网络` ——
 * 一字不差地建下去就多出一个几乎同名的顶级目录，等于把库分成两半。
 * 比较时忽略空白与大小写，逐级匹配；命中的层级换成库里真实的段名，
 * 没命中的（真要新建的那层）保持原样。 */
function normSeg(s) {
    return String(s == null ? "" : s).replace(/\s+/g, "").toLowerCase();
}

/* 真要新建的那一层也得能落地：Windows 不允许 <>:"|?* 和控制字符，
 * 也不允许目录名以空格或点结尾（`网络 `、`v1.`）。这些就地换成空格再收紧。 */
function cleanDirSeg(s) {
    return String(s == null ? "" : s)
        .replace(/[<>:"|?*\u0000-\u001f]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/[. ]+$/, "")
        .slice(0, 60);
}

function resolveDirAgainst(path, allDirs) {
    const segs = String(path || "").split("/").map((s) => s.trim()).filter(Boolean);
    if (!segs.length) return { path: "", fixes: [] };
    /* normParent -> Map(normChild -> 真实 child) */
    const kids = new Map();
    for (const d of allDirs || []) {
        let pre = "";
        for (const p of String(d || "").split("/").map((s) => s.trim()).filter(Boolean)) {
            const key = normSeg(pre);
            let m = kids.get(key);
            if (!m) { m = new Map(); kids.set(key, m); }
            if (!m.has(normSeg(p))) m.set(normSeg(p), p);
            pre = pre ? pre + "/" + p : p;
        }
    }
    const out = [];
    const fixes = [];
    let cur = "";
    for (const s of segs) {
        const m = kids.get(normSeg(cur));
        const hit = m ? m.get(normSeg(s)) : null;
        let real = hit || s;
        if (hit) {
            if (hit !== s) fixes.push({ from: s, to: hit, kind: "name" });
        } else {
            /* 新的一层：先过一遍文件系统能接受的字符 */
            const safe = cleanDirSeg(real);
            if (safe !== real) fixes.push({ from: real, to: safe, kind: "chars" });
            real = safe;
        }
        if (!real) continue;
        out.push(real);
        cur = cur ? cur + "/" + real : real;
    }
    return { path: out.join("/"), fixes };
}
/* ---------------- 面板主体（左侧栏视图 / 弹窗 共用） ----------------
 * 左侧栏版：常驻的干净目录树（无 files、无附件），顶部一个搜索框。
 * 弹窗版：宽面板，搜索优先（结果带目录/标签等更多信息）。
 * 两者共用 FinderPanel，只是 compact 标志与宿主不同。 */

const VIEW_TYPE = "xyblue135-files-diy-view";

/* 层级缩进：每层 14px，第一层左边留 6px。
 * 缩进不再写进 padding-left，而是由行首一根固定宽度的「竖线栏」(.qf-rails) 撑出来 ——
 * 栏里按 14px 铺一张竖线网格，正好落在每层折叠箭头的中线上。
 * 于是一支展开的分支从上往下能连出一根贯穿的竖线，谁套着谁一眼看得出来。 */
const INDENT_STEP = 14;
const INDENT_BASE = 6;

/* 打开一篇笔记：拿 TFile 走 leaf.openFile，**不要**把 path 当链接文本喂给 openLinkText。
 * openLinkText 会把 `#` 当标题锚点（path#heading）—— 文件名里带 `#` 时（例：`…变成 #Uxxxx 的原因与解决方法.md`）
 * `#` 前面那截并不存在，Obsidian 就把这条未解析的链接当作「新建笔记」，
 * 每点一次就在同目录生出一个空 md（`变成.md`、`变成 1.md`、`变成 2.md` …）。
 * openFile 直接吃文件对象，路径原样使用、不经过链接语法解析。
 * 返回 true = 已交给 leaf.openFile；false = 调用方回退到旧的 openLinkText。 */
function openNoteFile(app, item, mode) {
    const ws = app && app.workspace;
    if (!ws || !item) return false;
    let file = item.file || null;
    if (!file && app.vault && typeof app.vault.getAbstractFileByPath === "function") {
        file = app.vault.getAbstractFileByPath(item.path);
    }
    if (!file) return false;
    let leaf = null;
    try {
        leaf = typeof ws.getLeaf === "function" ? ws.getLeaf(mode || false) : null;
    } catch (e) { leaf = null; }
    if (!leaf || typeof leaf.openFile !== "function") return false;
    try {
        Promise.resolve(leaf.openFile(file, { active: true })).catch(() => { });
        return true;
    } catch (e) {
        return false;
    }
}

class FinderPanel {
    constructor(host) {
        this.app = host.app;
        this.plugin = host.plugin;
        this.containerEl = host.containerEl;
        this.compact = !!host.compact;
        this.mode = "tree";
        this.active = 0;
        this.rows = [];
        this.chips = [];
        this.tailRows = [];               // 目录组的收口行（不在 rows 里，键盘选不到）
        this.expanded = null;
        this.filter = null;              // 当前筛选（null = 没筛，整棵树）
        this.destroyed = false;
        this._saveTimer = 0;
        this.newbarFolder = null;         // 新建条当前的目标目录（右键点的那个）
        this.onEscape = null;
    }

    get index() { return this.plugin.index; }
    get settings() { return this.plugin.settings; }

    /* ---------- 骨架 ---------- */

    mount() {
        const root = this.containerEl;
        root.empty();
        root.addClass("qf-panel");
        if (this.compact) root.addClass("is-compact");

        const head = root.createDiv({ cls: "qf-head" });
        this.input = head.createEl("input", {
            type: "text",
            cls: "qf-input",
            attr: {
                placeholder: this.compact
                    ? "筛选目录树：拼音 / @undone / /分类"
                    : "筛选目录树：标题 / 拼音首字母(fxdl) / @undone / @unopen / @过时 / @空 / @异名 / @名字 / @未知键 / @最近 / /分类 / #标签（多个条件用空格隔开即 AND）",
                spellcheck: "false",
                autocomplete: "off",
            },
        });
        this.input.addEventListener("input", () => this.onInput());
        this.input.addEventListener("keydown", (e) => this.onKey(e));

        const tools = (this.toolsEl = head.createDiv({ cls: "qf-tools" }));
        /* 新建笔记不再放顶部按钮：入口统一到目录行/笔记行的右键菜单，
         * 这样「建在哪个目录下」由你点的那个节点决定，不用先猜当前选中。 */
        this.iconBtn(tools, "chevrons-down", "全部展开", () => this.expandAll(true));
        this.iconBtn(tools, "chevrons-up", "全部折叠", () => this.expandAll(false));

        /* 常用命令条：把最高频的几个 @ 条件做成按钮，省得记语法 */
        /* 常用命令：按「结构 / 内容」分两组，每组一行小标题（真正的分组在 renderPresets 里建） */
        this.presetsEl = root.createDiv({ cls: "qf-presets" });
        /* 第三组只有「最近打开」。它不是体检条件，而是「我这几天在翻什么」。 */
        this.recentEl = root.createDiv({ cls: "qf-presets qf-presets-recent" });
        this.renderPresets();

        /* 新建笔记条：平时收起，点 + 才展开（面板窄，不能常驻一个空输入框） */
        this.newbarEl = root.createDiv({ cls: "qf-newbar is-hidden" });
        this.buildNewBar();

        /* 筛选状态条：正在筛的时候才出现，告诉用户命中多少、可一键清空。
         * 不写这个的话，筛选后目录树少了半边，很容易以为文件被删了。 */
        this.hitbarEl = root.createDiv({ cls: "qf-hitbar is-hidden" });

        this.body = root.createDiv({ cls: "qf-body" });
        /* 空白区域右键：只有「让 AI 建议目录」成立 —— 新建笔记得落在某个目录里，
         * 删除目录 / 复制文章都要指向具体节点。其余项照样列出来但置灰，
         * 菜单结构与右键目录时一致，免得以为「这里少了几个功能」。 */
        this.body.addEventListener("contextmenu", (e) => {
            const t = e && e.target;
            if (t && typeof t.closest === "function" && t.closest(".qf-row, .qf-tail")) return;
            this.blankMenu(e);
        });

        this.render();

        // 拼音表异步就绪后重绘一次（首帧可能还没加载完，搜索高亮会缺）
        Promise.resolve(ensurePinyin(this.app, this.plugin.manifest.dir)).then(() => {
            if (!this.destroyed && String((this.input && this.input.value) || "").trim()) this.render();
        });
    }

    destroy() {
        this.destroyed = true;
        this.rows = [];
        this.tailRows = [];
        this.expanded = null;
        if (this._saveTimer) window.clearTimeout(this._saveTimer);
    }

    focus() {
        if (this.input && this.input.focus) this.input.focus();
    }

    iconBtn(parent, icon, title, handler) {
        const btn = parent.createEl("button", { cls: "qf-icon-btn" });
        btn.title = title;
        try { btn.setAttribute("aria-label", title); } catch (e) { }
        try { obsidian_1.setIcon(btn, icon); } catch (e) { btn.setText("·"); }
        btn.addEventListener("click", (e) => { e.preventDefault(); handler(); });
        return btn;
    }

    /* ---------- 新建笔记 ---------- */

    /* 新建位置：选中的笔记 -> 它所在目录；选中的目录 -> 该目录；没选中 -> 搜索范围根。
     * 返回的是「容器目录」，真实路径还会再加一层同名目录（见 newNotePath）。 */
    newNoteFolder() {
        const row = this.rows[this.active];
        if (row && row.kind === "folder") return row.node.relPath || "";
        if (row && row.kind === "note") return row.node.item.dirRel || "";        /* 什么都没选：落在第一个白名单目录下（绝不要落到库根，自治系统之外） */
        return this.index.roots[0] || "";
    }

    buildNewBar() {
        const bar = this.newbarEl;
        if (!bar) return;
        bar.empty();
        this.newbarDir = bar.createSpan({ cls: "qf-newbar-dir" });
        this.newbarInput = bar.createEl("input", {
            type: "text",
            cls: "qf-newbar-input",
            attr: { placeholder: "新笔记名，Enter 创建", spellcheck: "false", autocomplete: "off" },
        });
        /* 这条输入条服务两种模式（笔记 / 文件夹），提示语和按钮文案由 openBar 改；
         * 这里只留一个尾巴说明，平时是空的。 */
        this.newbarTipEl = bar.createSpan({ cls: "qf-newbar-tip" });
        /* 这个输入框在面板内部：keydown 不能冒泡给面板的 onKey，否则 ↑↓ 会去移动树 */
        this.newbarInput.addEventListener("keydown", (e) => {
            e.stopPropagation();
            if (e.key === "Enter") { e.preventDefault(); this.commitNewNote(); }
            else if (e.key === "Escape") { e.preventDefault(); this.closeNewBar(); this.focus(); }
        });
        const ok = bar.createEl("button", { cls: "qf-newbar-ok", text: "创建" });
        this.newbarOkBtn = ok;
        ok.title = "Enter";
        ok.addEventListener("click", (e) => { if (e && e.preventDefault) e.preventDefault(); this.commitNewNote(); });
        const cancel = bar.createEl("button", { cls: "qf-newbar-cancel", text: "×" });
        cancel.title = "取消（Esc）";
        cancel.addEventListener("click", (e) => { if (e && e.preventDefault) e.preventDefault(); this.closeNewBar(); this.focus(); });
    }

    /* 右键第三项：生成「结构 + 提示词」，交给库外的网页版 AI 判断该放哪。
     * 刻意**不**预填当前光标所在的目录 —— 这个入口就是为了绕开「先归类再写」，
     * 目录要让 AI 从整棵结构里挑，不能被我点的位置带偏。 */
    openAiSuggest() {
        const modal = new AiSuggestModal(this.app, this);
        this.lastAiModal = modal;
        modal.open();
        return modal;
    }

    openNewBar(folder) {
        this.openBar("note", folder);
    }

    /* 「新建文件夹」和「新建笔记」共用一条输入条：同一个位置、同一个 Enter 提交，
     * 只换提示语和提交动作 —— 两者只差「建目录」还是「建 名字/名字.md」。 */
    openFolderBar(folder) {
        this.openBar("folder", folder);
    }

    openBar(kind, folder) {
        if (!this.newbarEl) return;
        this.newbarKind = kind === "folder" ? "folder" : "note";
        const f = folder == null ? this.newNoteFolder() : folder;
        /* 记住这次的目标目录：右键 A 目录后，键盘选中可能还停在 B，
         * 提交时若重新按「当前选中」推断，就会建到 B 去。 */
        this.newbarFolder = f;
        /* 显示时剥掉白名单前缀：面板太窄，`00-files-diy-…/0_代码` 会把输入框挤没，
         * 只留「相对白名单根」的那一段（多层用 " / " 连起来）。真实路径仍在 title 里。 */
        const stripRoot = (p) => {
            const rootName = String(this.index.roots[0] || "库根").split("/").filter(Boolean).pop() || "库根";
            const pre = this.index.roots.find((r) => p === r || p.indexOf(r + "/") === 0);
            if (!pre) return p || rootName;
            const rest = p === pre ? "" : p.slice(pre.length + 1);
            return rest ? rest.split("/").join(" / ") : rootName;
        };
        this.newbarEl.removeClass("is-hidden");
        this.newbarDir.setText(stripRoot(f) + " /");
        this.newbarEl.addClass(this.newbarKind === "folder" ? "is-folder" : "is-note");
        this.newbarEl.removeClass(this.newbarKind === "folder" ? "is-note" : "is-folder");
        if (this.newbarInput) {
            this.newbarInput.placeholder = this.newbarKind === "folder"
                ? "新文件夹名，Enter 创建" : "新笔记名，Enter 创建";
            this.newbarInput.value = "";
        }
        if (this.newbarOkBtn) this.newbarOkBtn.setText(this.newbarKind === "folder" ? "建文件夹" : "创建");
        if (this.newbarTipEl) this.newbarTipEl.setText(this.newbarKind === "folder" ? "只建目录，不建笔记" : "");
        this.newbarDir.title = this.newbarKind === "folder"
            ? "将创建目录：" + (f ? f + "/" : "") + "文件夹名"
            : "将创建：" + newNotePath(f, "笔记名");
        if (this.newbarInput && this.newbarInput.focus) this.newbarInput.focus();
    }

    closeNewBar() {
        this.newbarFolder = null;
        this.newbarKind = "note";
        if (!this.newbarEl) return;
        this.newbarEl.addClass("is-hidden");
        if (this.newbarInput) this.newbarInput.value = "";
    }

    async ensureFolder(path) {
        const vault = this.app.vault;
        const parts = String(path || "").split("/").map((s) => s.trim()).filter(Boolean);
        let cur = "";
        for (const p of parts) {
            cur = cur ? cur + "/" + p : p;
            if (vault.getAbstractFileByPath(cur)) continue;
            try {
                await vault.createFolder(cur);
            } catch (e) {
                /* 并发下可能已经被建好了；只有「确实还不在」才算失败 ——
                 * 以前这里无条件吞异常，目录名非法时会在后面 vault.create 处
                 * 报一句看不懂的「File already exists / 找不到父目录」。 */
                if (!vault.getAbstractFileByPath(cur)) {
                    throw new Error("建不了目录「" + cur + "」：" + (e && e.message ? e.message : e));
                }
            }
        }
    }

    /* 真正落盘：目录不存在就逐层建，然后写正文 + 空的 files/。
     * content 省略时用 14 键模板（右键新建）；给了就用它（导入现成 md）。 */
    async createNoteAt(folder, rawName, content) {
        const name = sanitizeNoteName(rawName);
        if (!name) throw new Error("笔记名是空的");
        const vault = this.app.vault;
        const base = String(folder || "").split("/").map((s) => s.trim()).filter(Boolean).join("/");
        let path = newNotePath(base, name);
        let i = 2;
        while (vault.getAbstractFileByPath(path)) path = newNotePath(base, name + " " + i++);
        const dir = path.slice(0, path.lastIndexOf("/"));
        if (dir) await this.ensureFolder(dir);
        /* 每篇自带 `files/`：同名目录下必有一个，空着也建（附件 + metadata.json 都放这里）。
         * 配合 Obsidian 原生附件目录 ./files，粘贴时就地落位，不依赖任何附件插件；
         * 粘贴图片/附件时目录已经是现成的。 */
        await this.ensureFolder(dir ? dir + "/files" : "files");
        const file = await vault.create(path, content || newNoteContent(name, new Date()));
        this.index.markDirty();
        this.render();
        new obsidian_1.Notice("已创建 " + path);
        try { if (file) this.app.workspace.getLeaf("tab").openFile(file); } catch (e) { }
        return path;
    }

    /* 创建：路径 = 分类/笔记名/笔记名.md，内容只写 5 个工作流键（AI_* 交给 metadata-ai）。
     * 重名不覆盖，自动加「 2」「 3」。 */
    async commitNewNote() {
        /* 新建条有两种模式：笔记（默认）/ 文件夹。同一条输入条，只换落盘动作，
         * 但提交时必须看「打开时是哪一种」，不能按当前别处状态猜。 */
        if (this.newbarKind === "folder") return this.commitNewFolder();
        const name = sanitizeNoteName(this.newbarInput && this.newbarInput.value);
        if (!name) { new obsidian_1.Notice("先写个笔记名"); return; }
        /* 优先用打开新建条时记下的目录（右键点的那个），没有再按当前选中推断 */
        const folder = this.newbarFolder == null ? this.newNoteFolder() : this.newbarFolder;
        try {
            await this.createNoteAt(folder, name);
            this.closeNewBar();
        } catch (e) {
            new obsidian_1.Notice("创建失败：" + (e && e.message ? e.message : e));
        }
    }

    /* 只建一个空目录（就字面意思：不写任何 md、不建 files）。建完立刻
     * markDirty + 重绘：空目录现在也会出现在树上（行尾标「空」），落盘后一眼就能看见。 */
    async commitNewFolder() {
        const raw = String((this.newbarInput && this.newbarInput.value) || "");
        const name = cleanDirSeg(raw);
        if (!name) { new obsidian_1.Notice("先写个文件夹名"); return; }
        if (name !== raw.trim()) new obsidian_1.Notice("名字里的非法字符已去掉：" + name);
        const parent = String(this.newbarFolder == null ? this.newNoteFolder() : this.newbarFolder || "")
            .split("/").map((s) => s.trim()).filter(Boolean).join("/");
        const path = (parent ? parent + "/" : "") + name;
        const vault = this.app.vault;
        try {
            /* 已存在：建到「名字 2」去，别覆盖、也别报一句看不懂的失败 */
            let target = path;
            let i = 2;
            while (vault.getAbstractFileByPath(target)) target = path + " " + i++;
            await this.ensureFolder(target);
            this.index.markDirty();
            this.render();
            new obsidian_1.Notice("已创建文件夹 " + target);
            this.closeNewBar();
            return target;
        } catch (e) {
            new obsidian_1.Notice("创建失败：" + (e && e.message ? e.message : e));
        }
    }

    /* ---------- 常用命令条 ---------- */

    renderPresets() {
        const box = this.presetsEl;
        if (!box) return;
        box.empty();
        this.chips = [];
        for (const g of PRESET_GROUPS) {
            const group = box.createDiv({ cls: "qf-preset-group" });
            group.createDiv({ cls: "qf-preset-head", text: g.label });
            const row = group.createDiv({ cls: "qf-preset-row" });
            for (const p of g.items) this.addChip(row, p.label, p.token, p.hint);
        }

        /* 第三组：最近打开。文案带条数，一眼知道记录里有多少（设了上限 40）。 */
        if (this.recentEl) {
            this.recentEl.empty();
            this.recentChip = this.addChip(
                this.recentEl,
                this.recentLabel(),
                "@最近",
                "在面板里最近点开过的笔记，最多 " + RECENT_MAX + " 篇，按打开时间倒序\n"
                + "只是本地使用记录（data.json），不写进笔记、不改 frontmatter"
            );
        }
        this.syncPresets();
    }

    /* 「最近打开 12」；还没点过任何一篇时不带数字 */
    recentLabel() {
        const list = this.plugin.settings.recentNotes;
        const n = Array.isArray(list) ? list.length : 0;
        return n ? "最近打开 " + n : "最近打开";
    }

    addChip(box, label, token, hint) {
        const btn = box.createEl("button", { cls: "qf-chip", text: label });
        btn.dataset.token = token;
        btn.title = token + "\n" + hint + "\n（再点一次取消）";
        btn.addEventListener("click", (e) => {
            if (e && e.preventDefault) e.preventDefault();
            this.applyPreset(token);
        });
        this.chips.push({ el: btn, token });
        return btn;
    }

    /* 点开一篇后只改这一个按钮的字，不整条重绘 —— 点完紧接着就要在编辑器里干活 */
    updateRecentChip() {
        const el = this.recentChip;
        if (!el) return;
        const s = this.recentLabel();
        if (el.textContent === s) return;          // 没变就不碰 DOM
        if (typeof el.setText === "function") el.setText(s);
        else el.textContent = s;
    }

    /* 输入框里已经有这个条件 -> 按钮点亮 */
    syncPresets() {
        const toks = String((this.input && this.input.value) || "").trim().split(/\s+/).filter(Boolean);
        for (const c of this.chips || []) c.el.toggleClass("is-on", toks.indexOf(c.token) >= 0);
        /* 记录条数可能在别处变过（另一个面板、或者笔记被删），顺手对齐一下 */
        this.updateRecentChip();
    }

    /* 点按钮 = 改输入框里的条件，和手打完全等价（不另开一套过滤逻辑）。
     * 但按钮是「一次只看一项」：点「缺元」就把「未完成」换掉，而不是 AND 在一起
     * （两个条件 AND 出来常常是空集，看着像没反应）。想组合就自己手打 @ 串。
     * 手打的关键词、/分类、#标签 不动 —— 按钮只接管 @ 这一族。 */
    applyPreset(token) {
        if (!this.input) return;
        const cur = String(this.input.value || "").trim();
        let toks = cur ? cur.split(/\s+/).filter(Boolean) : [];
        const at = toks.indexOf(token);
        if (at >= 0) {
            toks.splice(at, 1);                       // 再点一次 = 取消
        } else {
            toks = toks.filter((t) => t.charAt(0) !== "@");   // 换条件，不叠加
            toks.push(token);
        }
        this.input.value = toks.join(" ");
        this.onInput();
        this.focus();
    }

    /* ---------- 渲染分派 ---------- */

    /* 只有一种视图：目录树。条件不是「切到另一个页面去搜」，
     * 而是「在树上把不符合的枝叶剪掉」——上层的分类位置必须还在，
     * 否则就没法一眼看出「这批未完成集中在哪个目录」。 */
    render() {
        if (!this.input || this.destroyed) return;
        this.syncPresets();
        this.renderTree();
    }

    /* 文件增删改后刷新：当前行留在原位（新建/删除发生在别处时，别把视线甩走） */
    refresh() {
        const prev = this.rows[this.active] ? this.rows[this.active].node : null;
        const anchor = this.captureAnchor(prev);
        this.syncPresets();
        this.renderTree({ anchor });
    }

    onInput() {
        this.syncPresets();
        this.renderTree();
    }

    /* ---------- 目录树 ---------- */

    isExpanded(relPath) {
        return this.expanded ? this.expanded.has(relPath) : false;
    }

    initExpanded(tree) {
        if (this.expanded) return;
        const saved = this.settings.expandedDirs;
        if (Array.isArray(saved)) {
            this.expanded = new Set(saved);
            return;
        }
        // 首次：按设置展开到第 N 层（默认只展开顶层分类，避免一次渲染上千行）
        const limit = Math.max(0, Number(this.settings.defaultExpandDepth) || 0);
        const set = new Set();
        const walk = (node, depth) => {
            for (const c of node.children) {
                if (c.type !== "folder") continue;
                if (depth < limit) set.add(c.relPath);
                walk(c, depth + 1);
            }
        };
        walk(tree, 0);
        this.expanded = set;
    }

    setExpanded(relPath, on) {
        if (!this.expanded) this.expanded = new Set();
        if (on) this.expanded.add(relPath);
        else this.expanded.delete(relPath);
        this.saveExpanded();
    }

    saveExpanded() {
        if (this._saveTimer) window.clearTimeout(this._saveTimer);
        this._saveTimer = window.setTimeout(() => {
            if (this.destroyed) return;
            this.settings.expandedDirs = Array.from(this.expanded || []);
            this.plugin.saveSettings();
        }, 400);
    }

    expandAll(open) {
        const keep = this.rows[this.active] ? this.rows[this.active].node : null;
        const anchor = this.captureAnchor(keep);
        if (this.filter) {
            /* 筛选态：只处理「命中的目录」，别把整棵树的展开状态一起改了。
             * 筛选默认全折叠，所以这里只有「全部展开」有意义。
             * 空目录筛选（@空目录）时 counts 是空的，只展开 counts 等于什么都没展开
             * —— 把 blankDirs 一起放进去，否则六个空壳一个都看不到。 */
            const openSet = new Set(this.filter.counts.keys());
            if (this.filter.blankDirs) for (const p of this.filter.blankDirs) openSet.add(p);
            this.filter.open = open ? openSet : new Set();
            this.renderTree({ anchor });
            return;
        }
        const tree = this.index.tree();
        if (!this.expanded) this.expanded = new Set();
        if (!open) {
            this.expanded.clear();
        } else {
            const walk = (node) => {
                for (const c of node.children) {
                    if (c.type !== "folder") continue;
                    this.expanded.add(c.relPath);
                    walk(c);
                }
            };
            walk(tree);
        }
        this.saveExpanded();
        this.renderTree({ anchor });
    }

    /* opts.anchor = { node, top }：重建后把这一行还原到它在可视区里的原位置，
     * 用来做「展开/折叠后视线不动」（见 captureAnchor / restoreAnchor）。 */
    renderTree(opts) {
        if (!this.body || this.destroyed) return;
        const anchor = (opts && opts.anchor) || null;
        const q = String((this.input && this.input.value) || "").trim();
        this.mode = q ? "filter" : "tree";
        const tree = this.index.tree();
        this.initExpanded(tree);

        /* 展开集合由 buildFilter 自己按「条件是否变了」决定，这里不再额外记账 */
        this.filter = q ? this.buildFilter(q) : null;
        /* 最近打开：整棵树共用一份，别在 noteRow 里逐行 new Map（全展开 958 行） */
        this._recent = this.index.recentMap();

        this.body.empty();
        this.rows = [];
        this.tailRows = [];
        this.renderHitbar();

        /* 一条都没命中才出这个空态。注意 @空目录 命中 0 篇笔记是正常的 ——
         * 它命中「目录」，所以要连 blanks 一起算，否则筛空目录反而显示「没有匹配」。 */
        if (this.filter && !this.filter.total && !(this.filter.blanks > 0)) {
            this.body.createDiv({
                cls: "qf-empty",
                text: "没有匹配。路径还在，但树下已经没有笔记符合这组条件。换个条件或清空试试。",
            });
            return;
        }

        this.active = 0;
        this.renderChildren(tree);
        if (!this.rows.length) {
            this.body.createDiv({
                cls: "qf-empty",
                text: "白名单目录里没有笔记。检查设置里的「白名单目录」：" + (this.index.roots.join(" / ") || "(未设置，接管全库)"),
            });
            return;
        }
        /* 有锚点：把这行重新设为当前行，并且**不滚**，滚回原位由 restoreAnchor 负责 */
        let anchored = false;
        if (anchor) {
            const i = this.rows.findIndex((r) => r.node === anchor.node);
            if (i >= 0) { this.active = i; anchored = true; }
        }
        if (this.active >= this.rows.length) this.active = this.rows.length - 1;
        if (this.active < 0) this.active = 0;
        this.paint(!anchored);
        if (anchored) this.restoreAnchor(anchor);
    }

    /* ---------- 筛选：在树上剪枝，而不是把结果摊平成列表 ----------
     * 做法：先照旧用 search() 算出命中的笔记，只保留「命中的笔记 + 它们的祖先目录」，
     * 其余分支整段丢掉。这样目录层级还在，能看出「这批文章散在哪几个分类里」。
     * 顺带统计每个目录命中多少篇，用来在目录行显示「命中/总数」。 */
    buildFilter(q) {
        const items = this.index.search(q);
        const parsed = this.index.parseQuery(q);
        const matched = new Map();               // item.path -> 搜索结果（带 charPos）
        const counts = new Map();                // 目录 relPath -> 命中篇数
        for (const r of items) {
            matched.set(r.item.path, r);
            if (!r.item.dirRel) continue;
            const segs = r.item.dirRel.split("/");
            let acc = "";
            for (const s of segs) {
                acc = acc ? acc + "/" + s : s;
                counts.set(acc, (counts.get(acc) || 0) + 1);
            }
        }
        /* 空目录也要能筛出来（@空目录）—— 它没有笔记，剪枝规则天然会把它当「没货」剃掉，
         * 所以这里单独记一份命中目录，剪枝时给它们开口子。
         * 注意要连**祖先链**一起记：剪枝是一层一层往下过滤的，只记空壳自己
         * （如 `0_CICD/工具`）的话，父层 `0_CICD` 因为子树「没笔记」会先被剪掉，
         * 空壳根本没机会露出来 —— 表现就是「@空目录 只显示顶层那一两个」。 */
        const blankDirs = new Set();
        let blanks = 0;
        if (parsed.flags.some((f) => f.type === "blank")) {
            const walk = (node) => {
                for (const c of node.children || []) {
                    if (c.type !== "folder") continue;
                    if (!c.children.length) {
                        blankDirs.add(c.relPath);
                        blanks += 1;
                        /* 把这一路祖先都标成「有货」，让分支撑得住 */
                        let cur = c;
                        while (cur && cur.type === "folder" && cur.relPath) {
                            blankDirs.add(cur.relPath);
                            cur = cur.parent;
                        }
                    }
                    walk(c);
                }
            };
            walk(this.index.tree());
        }
        /* 默认全折叠：筛选只负责回答「哪些目录里有货」，展开哪一支由用户自己点。
         * 同一个条件下重绘（点目录、改开关）沿用上次的展开集合，否则点一下就被重置。 */
        let open;
        if (this.filter && this.filter.q === q) {
            open = new Set(this.filter.open);
        } else if (parsed.flags.some((f) => f.type === "recentopen")) {
            /* 「最近打开」最多 40 条，点它就是想看是哪几篇 —— 默认全展开，
             * 不然只看到一排目录和「12/72」，还得再点好几下。 */
            open = new Set(counts.keys());
        } else {
            open = new Set();
        }
        /* 筛「未完成」时顺带报一次全局进度：完成率 + 搁置多久。
         * 这是原「待完成工作台」里唯一没法在树上直接看出来的东西
         * （树上只告诉你「哪些目录里还有没写完的」）。 */
        let stats = null;
        if (parsed.states.indexOf("undone") >= 0) {
            const staleDays = Number(this.settings.staleDays) || 90;
            const cut = Date.now() - staleDays * 86400000;
            let done = 0, stale = 0;
            for (const it of this.index.items) {
                if (it.status === "done") done++;
                else if (it.status === "undone" && it.updated && it.updated < cut) stale++;
            }
            const all = this.index.items.length;
            stats = { done, all, stale, staleDays, rate: all ? Math.round((done / all) * 1000) / 10 : 0 };
        }
        return {
            q, total: items.length, matched, counts, open, stats, blankDirs, blanks,
            sorter: SORTERS[parsed.sort] || null,
        };
    }

    /* 筛选态下目录是否展开：只有一个来源 —— 这次筛选里用户点开过哪些目录 */
    isOpen(node) {
        if (!this.filter) return this.isExpanded(node.relPath);
        return this.filter.open.has(node.relPath);
    }

    /* 空目录 = 一个节点都没有（连空子目录都没有）。
     * 「有子目录但都没笔记」不算空 —— 展开就看得见东西，别把还有货的分支删掉。 */
    isBlankDir(node) {
        return !!(node && node.type === "folder" && !node.children.length);
    }

    /* 筛选态下一共有几篇：笔记 + 空目录。顶栏的「命中 N / 总 M」两边口径必须一致，
     * 不然筛「@空目录」时会显示「命中 3 / 768 篇」，看着像个 bug。 */
    totalCount() {
        const index = this.index.ensure();
        let n = index.items.length;
        const walk = (node) => {
            for (const c of node.children || []) {
                if (c.type !== "folder") continue;
                if (!c.children.length) n += 1;
                walk(c);
            }
        };
        walk(index.tree());
        return n;
    }

    renderHitbar() {
        const bar = this.hitbarEl;
        if (!bar) return;
        bar.empty();
        if (!this.filter) {
            bar.addClass("is-hidden");
            return;
        }
        bar.removeClass("is-hidden");
        const f = this.filter;
        const txt = bar.createSpan({
            cls: "qf-hit-text",
            text: "筛选中 · 命中 " + (f.total + (f.blanks || 0)) + " / " + this.totalCount() + " 项",
        });
        txt.title = "笔记 + 空目录。默认只列有货的目录，点目录行展开查看里面的笔记；顶部的展开按钮可一次全摊开";
        const clear = bar.createEl("button", { cls: "qf-hit-clear", text: "清空" });
        clear.title = "清空条件，回到完整目录树（Esc）";
        clear.addEventListener("click", (e) => {
            if (e && e.preventDefault) e.preventDefault();
            this.input.value = "";
            this.onInput();
            this.focus();
        });
        /* 筛未完成时的第二行：完成率与搁置数（全局口径，不是命中集的） */
        if (f.stats) {
            const sub = bar.createDiv({ cls: "qf-hit-sub" });
            sub.setText("完成率 " + f.stats.rate + "%（" + f.stats.done + "/" + f.stats.all + "）· 搁置 ≥" +
                f.stats.staleDays + " 天 " + f.stats.stale + " 篇");
            sub.title = "搁置 = 未完成且 updated 早于 " + f.stats.staleDays + " 天前；阈值可在插件设置里改";
        }
    }

    renderChildren(node) {
        const f = this.filter;
        for (const child of this.visibleKids(node)) {
            if (child.type === "folder") {
                this.rows.push({ kind: "folder", node: child, el: this.folderRow(child) });
                if (!this.isOpen(child)) continue;
                this.renderChildren(child);
                /* 收口线：展开的目录里还有子目录时，在尾巴上补一行细线。
                 * 没有它，几支展开的分支会连成一片 —— 看不出上一组到哪儿结束。
                 * 目录里只有笔记时不画：短清单本身就有边界，多一条线反而是噪音。 */
                if (this.visibleKids(child).some((c) => c.type === "folder")) this.tailRow(child);
            } else {
                const r = f ? f.matched.get(child.item.path) : null;
                this.rows.push({ kind: "note", node: child, el: this.noteRow(child, r && r.charPos), result: r || null });
            }
        }
    }

    /* 这一层实际要显示的子节点：筛选态下先剪枝，再按 ~排序 排同层笔记 */
    visibleKids(node) {
        const f = this.filter;
        let kids = node.children;
        if (f) {
            /* 目录留下 = 子树里有命中笔记，或它自己是「@空目录」命中的空壳 */
            kids = kids.filter((c) => (c.type === "folder"
                ? (f.counts.has(c.relPath) || (f.blankDirs && f.blankDirs.has(c.relPath)))
                : f.matched.has(c.item.path)));
            if (f.sorter) kids = this.sortBySorter(kids, f.sorter);
        }
        return kids;
    }

    /* 竖线栏宽度：第 1 层没有祖先，0；第 n 层留 n-1 段，每段 14px */
    railWidth(depth) {
        return Math.max(0, depth - 1) * INDENT_STEP;
    }

    /* 行首竖线栏。宽度写内联样式（层数不同宽度不同），线本身由 CSS 的
     * repeating 背景画，一张网格贴片宽 14px、线落在 +7px（箭头中线）。 */
    railsEl(row, depth) {
        const rails = row.createDiv({ cls: "qf-rails" });
        rails.style.width = this.railWidth(depth) + "px";
        return rails;
    }

    /* 用户在条件里写了 ~深度 / ~篇幅 / ~时间 / ~名称 时，同层笔记照那个排；
     * 目录永远在笔记前面，跨目录的顺序不能乱（否则结构就没了）。 */
    sortBySorter(kids, sorter) {
        const wrap = new Map();
        for (const c of kids) if (c.type === "note") wrap.set(c, { item: c.item });
        return kids.slice().sort((a, b) => {
            if (a.type !== b.type) return a.type === "folder" ? -1 : 1;
            if (a.type === "folder") return 0;
            return sorter(wrap.get(a), wrap.get(b));
        });
    }

    folderRow(node) {
        const f = this.filter;
        const depth = Math.max(0, node.depth || 0);
        const row = this.body.createDiv({ cls: "qf-row qf-folder" });
        /* 缩进按节点自己的层级算。以前传的是父层深度，顶层与二层目录都落到 6px，
         * 一展开多层就全贴左，看着像同一层。 */
        row.style.paddingLeft = INDENT_BASE + "px";
        this.railsEl(row, depth);
        if (f) row.addClass("is-hit");
        if (depth === 1) row.addClass("is-top");
        const tw = row.createSpan({ cls: "qf-twist" });
        try { obsidian_1.setIcon(tw, this.isOpen(node) ? "chevron-down" : "chevron-right"); } catch (e) { }
        row.createSpan({ cls: "qf-wname", text: node.name });
        /* 空目录（一篇笔记都没有）：行尾写「空」。没有这个记号时，展开的目录下面
         * 什么也不出，看着像渲染坏了 —— 其实它就是刚建好的壳。 */
        const blank = this.isBlankDir(node);
        if (blank) row.addClass("is-blank");
        if (f) {
            /* 命中数 / 总数：一眼看出这个目录是被整段留下还是只留了几篇。
             * 空目录在筛选态下命中恒为 0，写「0/0」像是「一篇都没剩」，
             * 其实它本来就一篇没有 —— 统一写「空」，和树态一致。 */
            if (blank) {
                row.createSpan({ cls: "qf-wcount is-hit", text: "空" });
            } else {
                const hit = f.counts.get(node.relPath) || 0;
                row.createSpan({ cls: "qf-wcount is-hit", text: hit + "/" + node.total });
            }
        } else {
            row.createSpan({ cls: "qf-wcount", text: blank ? "空" : String(node.total) });
        }
        row.title = node.relPath + (f ? " · 命中 " + (f.counts.get(node.relPath) || 0) + " / 共 " + node.total + " 篇" : (blank ? " · 空目录（还没有笔记）" : " · " + node.total + " 篇"));
        /* 右侧不再挂「+」：新建入口统一收到右键菜单，行里多一个按钮只会挡字。
         * 目录行的右键只有两项——新建笔记 / 删除目录。 */
        row.addEventListener("click", () => this.toggleFolder(node));
        row.addEventListener("contextmenu", (e) => this.folderMenu(e, node));
        return row;
    }

    /* 目录行右键：只放跟「这个目录」有关的动作。
     * 「创建文件夹」放在最前 —— 它最短、最常做（建个分类再往里写），
     * 和「新建笔记」挨着，建完立刻能在树上看到那一行。 */
    folderMenu(e, node) {
        e.preventDefault();
        const rel = node.relPath || "";
        const menu = new obsidian_1.Menu();
        menu.addItem((i) => i.setTitle("创建文件夹").setIcon("folder-plus")
            .onClick(() => this.openFolderBar(rel)));
        menu.addItem((i) => i.setTitle("新建笔记").setIcon("file-plus")
            .onClick(() => this.openNewBar(rel)));
        /* 紧挨着「新建笔记」：不确定该放哪时，先要一份可复制的结构 + 提示词，
         * 库外问完 AI 再把路径粘回来（插件本身不联网）。 */
        menu.addItem((i) => i.setTitle("新建笔记 · 让 AI 建议目录").setIcon("sparkles")
            .onClick(() => this.openAiSuggest()));
        menu.addItem((i) => i.setTitle("删除目录").setIcon("trash-2")
            .onClick(() => this.confirmDeleteFolder(node)));
        menu.showAtMouseEvent(e);
    }

    /* 笔记行右键：和目录行同一套动作，只是「删除」针对这篇；
     * 「创建文件夹」落在它所在的分类（和「新建笔记」同一个落点）。 */
    noteMenu(e, item) {
        e.preventDefault();
        const parent = this.newNoteParentOf(item);
        const menu = new obsidian_1.Menu();
        menu.addItem((i) => i.setTitle("创建文件夹").setIcon("folder-plus")
            .onClick(() => this.openFolderBar(parent)));
        menu.addItem((i) => i.setTitle("新建笔记").setIcon("file-plus")
            .onClick(() => this.openNewBar(parent)));
        menu.addItem((i) => i.setTitle("新建笔记 · 让 AI 建议目录").setIcon("sparkles")
            .onClick(() => this.openAiSuggest()));
        menu.addItem((i) => i.setTitle("删除笔记").setIcon("trash-2")
            .onClick(() => this.confirmDeleteNote(item)));
        /* 复制出来喂给 AI 用：写「未完成」和「需复核」的文章时，最常见的下一步
         * 就是把它整篇贴进网页版 AI。含元数据 = 让 AI 看到 status / 标签 / 摘要，
         * 更能判断该补什么；不含 = 只给正文，省 token、也避免 AI 被旧摘要带偏。 */
        menu.addSeparator();
        menu.addItem((i) => i.setTitle("复制文章（含元数据）").setIcon("copy")
            .onClick(() => this.copyArticle(item, true)));
        menu.addItem((i) => i.setTitle("复制文章（不含元数据）").setIcon("copy")
            .onClick(() => this.copyArticle(item, false)));
        menu.showAtMouseEvent(e);
    }

    /* 空白处右键。刻意保留灰掉的项：菜单形状和右键目录一样，
     * 灰 = 「这件事需要先点中一个目录 / 一篇笔记」，不是「不支持」。
     * 「创建文件夹」也灰：建在哪一层得先点中那个目录，空白处没有落点。 */
    blankMenu(e) {
        if (e && e.preventDefault) e.preventDefault();
        const menu = new obsidian_1.Menu();
        menu.addItem((i) => i.setTitle("创建文件夹").setIcon("folder-plus").setDisabled(true));
        menu.addItem((i) => i.setTitle("新建笔记").setIcon("file-plus").setDisabled(true));
        menu.addItem((i) => i.setTitle("新建笔记 · 让 AI 建议目录").setIcon("sparkles")
            .onClick(() => this.openAiSuggest()));
        menu.addItem((i) => i.setTitle("删除目录").setIcon("trash-2").setDisabled(true));
        menu.addSeparator();
        menu.addItem((i) => i.setTitle("复制文章（含元数据）").setIcon("copy").setDisabled(true));
        menu.addItem((i) => i.setTitle("复制文章（不含元数据）").setIcon("copy").setDisabled(true));
        menu.showAtMouseEvent(e);
        return menu;
    }

    /* 收口行：目录组末尾的一条细线，从该目录的箭头中线往右拉到面板边缘，
     * 和贯穿下来的竖线拼成「└」。只占 9px 高，且不进 this.rows ——
     * 键盘上下选择、is-active 高亮都不会停在它上面。 */
    tailRow(node) {
        const depth = Math.max(0, node.depth || 0);
        const row = this.body.createDiv({ cls: "qf-tail" });
        row.style.paddingLeft = INDENT_BASE + "px";
        /* 多留 8px：让目录自己那一层的竖线也画进这一行，才能和横线接上 */
        const rails = row.createDiv({ cls: "qf-rails" });
        rails.style.width = (this.railWidth(depth) + 8) + "px";
        row.createDiv({ cls: "qf-tail-line" });
        this.tailRows.push(row);
        return row;
    }

    noteRow(node, charPos) {
        const item = node.item;
        const depth = Math.max(0, node.depth || 0);
        const row = this.body.createDiv({ cls: "qf-row qf-note" });
        row.style.paddingLeft = INDENT_BASE + "px";
        this.railsEl(row, depth);
        /* 名字的左起点要和同层目录行对齐：目录是「箭头 14 + 间距 6」= 20px。
         * 笔记这边是「空档 + 间距 + 状态灯 7 + 间距」，中间每个相邻元素都吃一次 6px 的
         * flex 间距，所以空档只补差额 —— 有灯补 1px（1+6+7+6=20），没灯补 14px（14+6=20）。 */
        const dotOn = this.settings.showStatusDot !== false;
        const nameOffset = 20;
        const pad = row.createSpan({ cls: "qf-note-pad" });
        pad.style.width = (nameOffset - 6 - (dotOn ? 13 : 0)) + "px";
        if (dotOn) {
            row.addClass("has-dot");
            const dot = row.createSpan({ cls: "qf-dot" });
            if (item.status) {
                dot.dataset.status = item.status;
                dot.title = STATUS_LABEL[item.status] || item.status;
            } else {
                dot.addClass("is-none");
            }
        }
        /* 私密 = 整行压到 30% 透明度（CSS 里 .qf-note.is-private）。
         * 行样式只由笔记自身的 frontmatter 决定，筛不筛选都一样：
         * 按「私密」按钮前后是同一批行，样式不能因为条件变了就翻脸。 */
        if (item.visibility === "unopen") row.addClass("is-private");
        if (item.status === "undone") row.addClass("is-undone");
        const name = row.createSpan({ cls: "qf-wname" });
        name.innerHTML = highlightName(item.name, charPos && charPos.length ? charPos : null);
        this.flagDots(row, item);
        /* 最近在面板里点开过 -> 行尾一个 4px 小方块（方形，跟面板一致）。
         * 只是给人一点「这篇我刚看过」的线索，不参与筛选（筛选是 @最近）。 */
        if (this._recent && this._recent.has(item.path)) {
            row.addClass("is-recent");
            row.createSpan({ cls: "qf-recent-dot", attr: { title: "最近打开" } });
        }
        this.detailLine(row, item, this.railWidth(depth) + nameOffset);
        row.title = this.tooltip(item);
        row.addEventListener("click", (e) => {
            this.focus();
            this.openItem(item, e);
        });
        row.addEventListener("auxclick", (e) => {
            if (e.button === 1) { e.preventDefault(); this.openItem(item, { ctrlKey: true }); }
        });
        row.addEventListener("contextmenu", (e) => this.noteMenu(e, item));
        return row;
    }

    /* 行尾只剩时效文字（可用 / 部分可用 / 不可用）。
     * 私密以前在这里画一个灰方块，现在整行已经是 30% 透明度，方块纯属噪音，已删。
     * 只显示需要处理的（stale / old）可以关掉 showFreshAll。 */
    flagDots(parent, item) {
        if (this.settings.showMetaFlags === false) return;
        if (!item.freshness) return;
        if (item.freshness === "fresh" && this.settings.showFreshAll === false) return;
        const label = parent.createSpan({ cls: "qf-fresh" });
        label.dataset.fresh = item.freshness;
        label.setText(FRESH_LABEL[item.freshness]);
        label.title = "AI_freshness: " + FRESH_LABEL[item.freshness];
    }

    /* 第二行：AI_title / AI_tags / updated —— 不点进去也能知道这篇在讲什么。
     * 三段各自是 flex 子项：标题可收缩（被截断的永远是标题），标签和日期不收缩，
     * 所以窄栏里也一定能看到「#标签 2026-08-06」。
     * 三个开关默认全关；开了以后行变成两行，面板要拉宽一点才看得全。 */
    detailParts(item) {
        const s = this.settings;
        const out = [];
        if (s.showAiTitle) {
            /* AI_title 是「《A》《B》《C》」拆出来的候选标题列表，**全部**上第二行
             * （以前只放 titles[0]，等于把 AI 起的另外几个名字藏起来了）。
             * 只剔掉和笔记名完全一样的那个 —— 第一行已经写着它，再重复一遍纯属浪费高度。 */
            const all = (item.titles || []).filter((t) => t && t !== item.name);
            if (all.length) out.push({ cls: "qf-d-title", text: all.join(" · ") });
        }
        if (s.showAiTags && item.tags.length) {
            /* 只放 2 个：第 3 个标签会再吃掉 50px，标题就只剩十几个字了。
             * 完整标签在悬停提示里。 */
            out.push({ cls: "qf-d-tag", text: item.tags.slice(0, 2).map((t) => "#" + t).join(" ") });
        }
        if (s.showUpdated && item.updated) {
            out.push({ cls: "qf-d-time", text: fmtDate(item.updated) });
        }
        return out;
    }

    /* indentPx = 名字从行首内容区起算的偏移（竖线栏 + 状态灯），
     * 第二行靠它和第一行的名字左对齐 —— 层级越深，这里越大。 */
    detailLine(parent, item, indentPx) {
        const parts = this.detailParts(item);
        if (!parts.length) return null;
        /* 这三样一律在第二行，哪怕只剩一个日期也一样 ——
         * 以前「只开启更新时间」会把日期塞到第一行末尾，结果元数据越残缺越像第一行挂着杂字，
         * 版面在「单行 / 两行」之间来回跳。现在只要有内容就是两行，行高稳定。 */
        parent.addClass("has-detail");
        const box = parent.createDiv({ cls: "qf-detail", title: parts.map((p) => p.text).join("  ·  ") });
        if (indentPx) box.style.paddingLeft = indentPx + "px";
        for (const p of parts) box.createSpan({ cls: p.cls, text: p.text });
        return box;
    }

    /* 悬停详情：路径 / AI 标题 / 摘要 / 指标一行 / 时效说明 */
    tooltip(item) {
        const lines = [];
        if (item.rel) lines.push(item.rel);
        /* AI_title 是候选标题列表：主标题一行，别名各占一行（和笔记名重复的不再重复写） */
        const alt = (item.titles || []).filter((t) => t && t !== item.name);
        if (alt.length) lines.push(alt.join("\n"));
        if (item.summary) { lines.push(""); lines.push(item.summary); }
        const bits = [];
        if (item.status) bits.push(STATUS_LABEL[item.status]);
        if (item.visibility) bits.push(STATUS_LABEL[item.visibility]);
        if (item.depth != null) bits.push("深度 " + item.depth);
        if (item.tokens) bits.push(item.tokens + " 字");
        if (item.freshness) bits.push("时效 " + (FRESH_LABEL[item.freshness] || item.freshness));
        if (item.verified) bits.push("验证 " + fmtDate(item.verified));
        if (item.updated) bits.push("更新 " + fmtDate(item.updated));
        if (bits.length) { lines.push(""); lines.push(bits.join(" · ")); }
        if (item.missing && item.missing.length) lines.push("元数据缺：" + item.missing.join(" / "));
        if (item.nameIssues && (item.nameIssues.fail.length || item.nameIssues.warn.length)) {
            lines.push("名字不合规：" + item.nameIssues.fail.concat(item.nameIssues.warn).join("；"));
        }
        if (item.freshNote) lines.push(item.freshNote);
        return lines.join("\n");
    }

    toggleFolder(node) {
        /* 先量一下这一行现在在屏幕上的位置，重建完再放回同一处。
         * 不记锚点的话，用户点哪个子目录，那个目录就会自己跑到顶部或底部。 */
        const anchor = this.captureAnchor(node);
        if (this.filter) {
            /* 筛选态：折叠状态只活在这次筛选里，不写进 expandedDirs，
             * 免得筛一次就改掉用户平时的树形展开习惯。 */
            if (this.isOpen(node)) this.filter.open.delete(node.relPath);
            else this.filter.open.add(node.relPath);
            this.renderTree({ anchor });
            return;
        }
        this.setExpanded(node.relPath, !this.isExpanded(node.relPath));
        this.renderTree({ anchor });
    }

    /* ---------- 交互 ---------- */

    /* scroll=false：只刷高亮，不动滚动。展开/折叠时用得到 —— 那种场合
     * 「保持眼睛看到的位置」比「把选中行拉进视野」重要得多。 */
    paint(scroll) {
        for (let i = 0; i < this.rows.length; i++) {
            this.rows[i].el.toggleClass("is-active", i === this.active);
        }
        if (scroll === false) return;
        const el = this.rows[this.active] && this.rows[this.active].el;
        if (el && el.scrollIntoView) el.scrollIntoView({ block: "nearest" });
    }

    /* ---------- 滚动锚点 ----------
     * 每次展开/折叠都是整棵树重建（body.empty() + 重新 createDiv）。空的瞬间
     * 滚动容器高度归零，浏览器会把 scrollTop 钳到 0 —— 于是点一下子目录，
     * 树先弹回顶部；紧接着 revealNode 又对新行做 scrollIntoView('nearest')，
     * 对靠下的行就是「贴着底边露出来」。两个动作叠在一起，用户看到的就是
     * 「我点的文件夹自己跳到最上面/最下面去了」。
     * 正确做法：重建前记下被点那行相对可视区顶部的位置，重建后按同一位置还原
     * scrollTop。这样目录行原地不动，子项就在它下面长出来 —— 真正的「跟手」。 */
    captureAnchor(node) {
        const body = this.body;
        if (!body || !node) return null;
        if (typeof body.getBoundingClientRect !== "function") return null;
        for (const r of this.rows) {
            if (!r || r.node !== node || !r.el) continue;
            if (typeof r.el.getBoundingClientRect !== "function") return null;
            const top = r.el.getBoundingClientRect().top - body.getBoundingClientRect().top;
            return { node, top };
        }
        return null;
    }

    restoreAnchor(anchor) {
        const body = this.body;
        const row = this.rows[this.active];
        if (!anchor || !body || !row || !row.el) return;
        if (typeof row.el.getBoundingClientRect !== "function") return;
        const now = row.el.getBoundingClientRect().top - body.getBoundingClientRect().top;
        const delta = now - anchor.top;
        if (Math.abs(delta) >= 0.5) body.scrollTop = (body.scrollTop || 0) + delta;
    }

    revealNode(node) {
        if (!node) return;
        for (let i = 0; i < this.rows.length; i++) {
            if (this.rows[i].node === node) {
                this.active = i;
                this.paint();
                return;
            }
        }
    }

    move(d) {
        const n = this.rows.length;
        if (!n) return;
        this.active = (this.active + d + n) % n;
        this.paint();
    }

    onKey(e) {
        if (e.isComposing) return;                       // 中文输入法组词期间不劫持
        const hasText = !!String(this.input.value || "").trim();
        const row = this.rows[this.active];

        if (e.key === "ArrowDown") { e.preventDefault(); this.move(1); return; }
        if (e.key === "ArrowUp") { e.preventDefault(); this.move(-1); return; }

        if (e.key === "Enter") {
            e.preventDefault();
            if (!row) return;
            if (row.kind === "folder") this.toggleFolder(row.node);
            else this.openItem(row.node.item, e);
            return;
        }

        if (e.key === "Escape") {
            if (hasText) {
                e.preventDefault();
                this.input.value = "";
                this.renderTree();
            } else if (this.onEscape) {
                e.preventDefault();
                this.onEscape();
            }
            return;
        }

        if (e.altKey && (e.key === "c" || e.key === "C")) {
            if (!row || !row.node || !row.node.item) return;
            e.preventDefault();
            try { navigator.clipboard.writeText(row.node.item.path); } catch (err) { }
            return;
        }

        if (hasText) return;                              // 下面只服务树模式

        if (e.key === "ArrowRight") {
            e.preventDefault();
            if (!row) return;
            if (row.kind === "folder") {
                if (!this.isExpanded(row.node.relPath)) this.toggleFolder(row.node);
                else if (this.rows[this.active + 1] && this.rows[this.active + 1].node.parent === row.node) this.move(1);
            }
            return;
        }

        if (e.key === "ArrowLeft") {
            e.preventDefault();
            if (!row) return;
            if (row.kind === "folder" && this.isExpanded(row.node.relPath)) {
                this.toggleFolder(row.node);
                return;
            }
            const parent = row.node && row.node.parent;
            if (parent && parent.relPath) this.revealNode(parent);
            return;
        }
    }

    openItem(item, e) {
        let mode = false;
        if (e && (e.ctrlKey || e.metaKey)) mode = "tab";
        else if (e && e.shiftKey) mode = "split";
        /* 先记账再打开：openLinkText 会切走焦点，把记录挂在它后面容易漏 */
        this.plugin.recordRecent(item.path);
        this.markRecentRow(item);
        this.updateRecentChip();
        /* 必须走 openNoteFile：路径里有 `#` 时 openLinkText 会把 `#` 当标题锚点，
         * 解析失败反手新建一个空 md（详见 openNoteFile 注释）。 */
        if (!openNoteFile(this.app, item, mode)) {
            this.app.workspace.openLinkText(item.path, "", mode);
        }
    }

    /* 就地给刚点的那一行加标记，不整棵重绘 —— 重绘会动滚动位置。
     * 下次任何重绘时 noteRow 会照 _recent 自己补上，两条路径结果一致。 */
    markRecentRow(item) {
        if (this._recent) this._recent.set(item.path, Date.now());
        const row = (this.rows || []).find((r) => r.node && r.node.item && r.node.item.path === item.path);
        if (!row || !row.el || row._recentMarked) return;
        row._recentMarked = true;
        if (row.el.addClass) row.el.addClass("is-recent");
        if (row.el.createSpan) row.el.createSpan({ cls: "qf-recent-dot", attr: { title: "最近打开" } });
    }

    /* 笔记行右键：同样只有两项。
     * 「新建笔记」落在这一篇的上一级（分类），不会落进文章目录里再套一层。 */
    noteMenu(e, item) {
        e.preventDefault();
        const menu = new obsidian_1.Menu();
        menu.addItem((i) => i.setTitle("新建笔记").setIcon("file-plus")
            .onClick(() => this.openNewBar(this.newNoteParentOf(item))));
        menu.addItem((i) => i.setTitle("新建笔记 · 让 AI 建议目录").setIcon("sparkles")
            .onClick(() => this.openAiSuggest()));
        menu.addItem((i) => i.setTitle("删除笔记").setIcon("trash-2")
            .onClick(() => this.confirmDeleteNote(item)));
        /* 复制出来喂给 AI 用：写「未完成」和「需复核」的文章时，最常见的下一步
         * 就是把它整篇贴进网页版 AI。含元数据 = 让 AI 看到 status / 标签 / 摘要，
         * 更能判断该补什么；不含 = 只给正文，省 token、也避免 AI 被旧摘要带偏。 */
        menu.addSeparator();
        menu.addItem((i) => i.setTitle("复制文章（含元数据）").setIcon("copy")
            .onClick(() => this.copyArticle(item, true)));
        menu.addItem((i) => i.setTitle("复制文章（不含元数据）").setIcon("copy")
            .onClick(() => this.copyArticle(item, false)));
        menu.showAtMouseEvent(e);
    }

    /* 复制整篇 / 只复制正文。含元数据 = 文件原文（frontmatter + 正文）；
     * 不含 = 去掉 frontmatter 的正文。两种都把 CRLF 归一成 LF：
     * 粘到网页输入框里带 \r 只会多出看不见的空行。 */
    copyArticle(item, withMeta) {
        const file = item && item.file;
        const vault = this.app && this.app.vault;
        if (!file || !vault || typeof vault.read !== "function") {
            new obsidian_1.Notice("读不到这个文件");
            return;
        }
        const name = item.name;
        Promise.resolve(vault.read(file)).then((text) => {
            const raw = String(text == null ? "" : text);
            const out = (withMeta ? raw : splitFrontmatter(raw).body)
                .replace(/\r\n?/g, "\n").trim();
            if (!out) {
                new obsidian_1.Notice(withMeta ? "这篇是空的" : "这篇只有元数据，没有正文");
                return;
            }
            this.copyText(out, (withMeta ? "已复制「" + name + "」（含元数据）" : "已复制「" + name + "」正文（不含元数据）")
                + " · " + out.length.toLocaleString("zh-CN") + " 字");
        }).catch(() => new obsidian_1.Notice("读不了这个文件"));
    }

    /* 面板内统一的「复制到剪贴板」：navigator.clipboard 可能不存在（老版本 / 权限被拒），
     * 那种情况下要明确说失败，别静默什么都没发生。 */
    copyText(text, msg) {
        const s = String(text == null ? "" : text);
        const done = (ok) => new obsidian_1.Notice(ok ? (msg || "已复制") : "复制失败，请手动全选复制");
        try {
            if (typeof navigator !== "undefined" && navigator && navigator.clipboard && navigator.clipboard.writeText) {
                const p = navigator.clipboard.writeText(s);
                if (p && typeof p.then === "function") p.then(() => done(true), () => done(false));
                else done(true);
                return;
            }
        } catch (e) { }
        done(false);
    }

    /* 一篇笔记的「载体」：库里是 分类/文章名/文章名.md + 同目录 files/。
     * 目录名与笔记名一致 = 这篇代表整个文章目录，删除要连 files 一起删；
     * 名字不一致（分类/子目录/a.md 这种）就只针对文件本身。 */
    noteCarrier(item) {
        const dir = item.dirRel || "";
        const base = dir ? dir.split("/").pop() : "";
        if (dir && base === item.name) return { kind: "folder", path: dir };
        return { kind: "file", path: item.path };
    }

    /* 文章目录的上一级：右键「新建笔记」要落在分类里，别落进文章目录再套一层 */
    newNoteParentOf(item) {
        const carrier = this.noteCarrier(item);
        if (carrier.kind !== "folder") return item.dirRel || "";
        const cut = carrier.path.lastIndexOf("/");
        return cut < 0 ? "" : carrier.path.slice(0, cut);
    }

    confirmDeleteNote(item) {
        const carrier = this.noteCarrier(item);
        return this.openDeleteConfirm({
            title: carrier.kind === "folder" ? "删除这条笔记" : "删除这个文件",
            path: carrier.path,
            kind: carrier.kind,
        });
    }

    confirmDeleteFolder(node) {
        return this.openDeleteConfirm({ title: "删除这个目录", path: node.relPath, kind: "folder" });
    }

    /* 统计要删掉的东西：md 几篇、附件几个（files 里那些）。
     * 确认框必须把这个数字说出来 —— 「删一整个目录」和「删一个文件」差得太远。 */
    deleteStats(path) {
        const vault = this.app.vault;
        const files = typeof vault.getFiles === "function" ? vault.getFiles() : [];
        const inside = files.filter((f) => f.path === path || f.path.indexOf(path + "/") === 0);
        const md = inside.filter((f) => f.extension === "md").length;
        return { md, other: inside.length - md, total: inside.length };
    }

    openDeleteConfirm(opts) {
        const modal = new DeleteConfirmModal(this.app, {
            title: opts.title,
            path: opts.path,
            kind: opts.kind,
            stats: this.deleteStats(opts.path),
            onConfirm: () => this.doDelete(opts.path),
        });
        this.lastDeleteModal = modal;     // 测试与调试可以直接拿它点「删除」
        modal.open();
        return modal;
    }

    async doDelete(path) {
        const vault = this.app.vault;
        const target = vault.getAbstractFileByPath(path);
        if (!target) {
            new obsidian_1.Notice("找不到：" + path + "（可能已经删了）");
            return;
        }
        try {
            /* 走系统回收站（第二参数 true）：删错了还能从回收站捞回来，
             * 直接 vault.delete 才是真的没救。 */
            if (typeof vault.trash === "function") await vault.trash(target, true);
            else await vault.delete(target);
            this.index.markDirty();
            this.render();
            new obsidian_1.Notice("已删除：" + path);
        } catch (e) {
            new obsidian_1.Notice("删除失败：" + (e && e.message ? e.message : e));
        }
    }
}

/* ---------------- 删除确认 ----------------
 * 删除是不可逆的，所以每次都在这里停一下：写清楚「删哪个路径」「几篇笔记几个附件」
 * 「files 也一起没了」，确认按钮才是红色警告样式。 */

/* ---------------- 「让 AI 建议目录」弹窗 ----------------
 * 纯离线：只生成文本、解析回填，**不发任何网络请求、不读 API Key**。
 * 流程：复制 → 贴到网页版 AI（连同文章一起）→ 把 AI 回的「路径: …」粘回来 →
 *       点「在这个目录新建笔记」，走的是和右键新建同一条 openNewBar 路径。
 */
class AiSuggestModal extends obsidian_1.Modal {
    constructor(app, panel) {
        super(app);
        this.panel = panel;
        this.withNotes = panel.settings.aiPromptWithNotes === true;
        this.prompt = null;
        this.textEl = null;
        this.statEl = null;
        this.answerEl = null;
        this.resultEl = null;
        this.openBtn = null;
        this.footHintEl = null;       // 吸底行的「→ 目标目录」摘要
        this.bodyEl = null;           // 正文框（第一优先级：直接粘 md）
        this.bodyStatEl = null;
        this.clearBodyBtn = null;
        this.bodyFrom = "";           // 正文来自哪个文件（粘的就没有文件名）
        this.article = null;          // { name, text } —— 由 bodyEl 的内容派生
        this._dirsCache = null;       // indexDirs() 的缓存
    }

    onOpen() {
        const { contentEl, modalEl } = this;
        if (modalEl && modalEl.addClass) modalEl.addClass("qf-ai-modal");
        contentEl.empty();
        contentEl.addClass("qf-ai");
        contentEl.createEl("h3", { text: "新建笔记 · 让 AI 建议目录" });
        contentEl.createEl("p", {
            cls: "setting-item-description",
            text: "插件不联网、不调模型。左边是「和 AI 打交道」：复制提示词去问，再把 AI 回的那两行粘回来；" +
                "右边是「这篇笔记本身」：起个名字，正文写好就直接粘 md（不粘也行，那就建空模板）。" +
                "两栏填好，点底部「在这个目录新建笔记」即落盘。",
        });

        /* ================= 左右两栏，一共四步 =================
         * 左栏 = 和 AI 通信（① 复制 → ② 粘回路径），右栏 = 这篇笔记本身（③ 名字 → ④ 正文）。
         * 以前四件事竖着排成一长条，打开就得往下滚才看得到名字和正文；
         * 拆两栏后「问 AI」和「写这篇」互不干扰，也少滚一半。
         * DOM 顺序仍是 1→2→3→4，所以窄窗口塌成单列时顺序天然正确（不会出现 3,4,1,2）。 */
        const cols = contentEl.createDiv({ cls: "qf-ai-cols" });
        const colL = cols.createDiv({ cls: "qf-ai-col qf-ai-col-left" });
        const colR = cols.createDiv({ cls: "qf-ai-col qf-ai-col-right" });

        /* ================= ① 复制提示词 + 结构 ================= */
        const step1 = colL.createDiv({ cls: "qf-ai-step" });
        const head1 = step1.createDiv({ cls: "qf-ai-step-head" });
        head1.createSpan({ cls: "qf-ai-step-no", text: "1" });
        head1.createSpan({ cls: "qf-ai-step-title", text: "复制提示词 + 结构，去问 AI" });

        /* 选项：结构里带不带已有文章名 */
        const optRow = step1.createDiv({ cls: "qf-ai-opt" });
        const lab = optRow.createEl("label");
        const cb = lab.createEl("input");
        cb.type = "checkbox";
        cb.checked = this.withNotes;
        this.notesCb = cb;
        lab.createSpan({ text: " 带上已有文章名（判断更准、更费 token；默认关）" });
        cb.addEventListener("change", () => {
            this.withNotes = !!cb.checked;
            try {
                this.panel.settings.aiPromptWithNotes = this.withNotes;
                this.panel.plugin.saveSettings();
            } catch (e) { }
            this.renderPrompt();
            this.previewAnswer();
        });

        /* 复制条：两个按钮是这一步唯一的动作，单独一行、紧跟选项下面 */
        const bar = step1.createDiv({ cls: "qf-ai-btns qf-ai-btns-copy" });
        const copy = bar.createEl("button", { cls: "mod-cta", text: "复制提示词 + 结构" });
        this.copyBtn = copy;
        copy.addEventListener("click", (e) => {
            if (e && e.preventDefault) e.preventDefault();
            this.copy(this.payload());
        });
        const copyTree = bar.createEl("button", { text: "只复制目录结构" });
        this.copyTreeBtn = copyTree;
        copyTree.addEventListener("click", () =>
            this.copy(this.prompt ? this.prompt.tree : "", "目录结构已复制"));

        this.statEl = step1.createDiv({ cls: "qf-ai-stat" });
        this.textEl = step1.createEl("textarea", { cls: "qf-ai-text" });
        this.textEl.readOnly = true;
        this.textEl.spellcheck = false;
        /* 不抢焦点：这是只读预览，focus 它会把光标丢进 2 万字的中间，
         * 接着敲键毫无反应，这就是「点了不跟手」的来源之一。 */

        /* ================= ② 粘回 AI 的路径 ================= */
        const step2 = colL.createDiv({ cls: "qf-ai-step" });
        const head2 = step2.createDiv({ cls: "qf-ai-step-head" });
        head2.createSpan({ cls: "qf-ai-step-no", text: "2" });
        head2.createSpan({ cls: "qf-ai-step-title", text: "把 AI 的「路径:」粘回来" });

        /* 回填：把 AI 的回答整段粘进来就行，解析器只认「路径:」那一行 */
        this.answerEl = step2.createEl("textarea", { cls: "qf-ai-answer" });
        this.answerEl.addEventListener("input", () => this.previewAnswer());
        const answerRow = step2.createDiv({ cls: "qf-ai-answer-foot" });
        this.resultEl = answerRow.createDiv({ cls: "qf-ai-result" });
        this.copyDirBtn = answerRow.createEl("button", { text: "复制目录路径" });
        this.copyDirBtn.addEventListener("click", () => {
            const s = this.suggested();
            if (s) this.copy(s.path, "目录路径已复制");
            else new obsidian_1.Notice("先粘回 AI 给出的路径");
        });

        /* ================= ③ 起名字（右栏） =================
         * 名字贴在上面：正文粘进来时，H1 会自动填到这里，顺手就能改。 */
        const step3 = colR.createDiv({ cls: "qf-ai-step" });
        const head3 = step3.createDiv({ cls: "qf-ai-step-head" });
        head3.createSpan({ cls: "qf-ai-step-no", text: "3" });
        head3.createSpan({ cls: "qf-ai-step-title", text: "起个名字" });

        const nameRow = step3.createDiv({ cls: "qf-ai-name" });
        nameRow.createSpan({ cls: "qf-ai-name-lab", text: "笔记名" });
        this.nameEl = nameRow.createEl("input", { cls: "qf-ai-name-input", type: "text" });
        this.nameEl.placeholder = "粘了正文会自动取 H1；写完按回车即建";
        this.nameEl.addEventListener("keydown", (e) => {
            if (e.key === "Enter") { e.preventDefault(); this.pick(); }
        });

        /* ================= ④ 正文（右栏） =================
         * 正文只有这一个入口：直接粘，或点「从文件选」让文件内容填进这个框。
         * 选文件后内容会覆盖框里已有的东西（会 Notice 说一声），下游不再区分来源。 */
        const step4 = colR.createDiv({ cls: "qf-ai-step" });
        const head4 = step4.createDiv({ cls: "qf-ai-step-head" });
        head4.createSpan({ cls: "qf-ai-step-no", text: "4" });
        head4.createSpan({ cls: "qf-ai-step-title", text: "正文（可选）" });

        const bodyHead = step4.createDiv({ cls: "qf-ai-body-head" });
        bodyHead.createSpan({ cls: "qf-ai-body-hint", text: "直接粘 md" });
        this.bodyStatEl = bodyHead.createSpan({ cls: "qf-ai-body-stat", text: "还没粘：只建一篇空模板" });
        const pickFile = bodyHead.createEl("button", { cls: "qf-ai-body-pick", text: "从文件选" });
        this.clearBodyBtn = bodyHead.createEl("button", { cls: "qf-ai-body-pick", text: "清空" });

        this.bodyEl = step4.createEl("textarea", { cls: "qf-ai-body" });
        this.bodyEl.spellcheck = false;
        this.bodyEl.placeholder =
            "把正文 md 粘进这里（Ctrl+V）。粘了就会一起复制给 AI，建笔记时也直接当正文；\n" +
            "不粘也行 —— 那就只建一篇 14 键的空模板。";
        this.bodyEl.addEventListener("input", () => this.onBodyInput());

        /* 原生 file input 藏起来，只留一个小按钮 */
        this.fileInput = step4.createEl("input", { cls: "qf-ai-file-input" });
        this.fileInput.type = "file";
        this.fileInput.accept = ".md,.markdown,.txt,text/markdown,text/plain";
        pickFile.addEventListener("click", (e) => {
            if (e && e.preventDefault) e.preventDefault();
            if (this.fileInput && this.fileInput.click) this.fileInput.click();
        });
        this.clearBodyBtn.addEventListener("click", (e) => {
            if (e && e.preventDefault) e.preventDefault();
            if (this.fileInput) this.fileInput.value = "";
            this.setArticle(null);
        });
        this.fileInput.addEventListener("change", () => this.readArticleFile());

        this.setArticle(null);

        /* ================= 吸底：目标目录 + 落盘按钮 =================
         * 两栏都不短，按钮必须一直贴在视口底部；左边顺手把「要建到哪」再写一遍，
         * 免得眼睛在右栏写名字时，还得回头找左栏那行结果。 */
        const foot = contentEl.createDiv({ cls: "qf-ai-foot" });
        const footRow = foot.createDiv({ cls: "qf-ai-foot-row" });
        this.footHintEl = footRow.createDiv({ cls: "qf-ai-result qf-ai-foot-hint" });
        const bar2 = footRow.createDiv({ cls: "qf-ai-btns qf-ai-foot-btns" });
        this.openBtn = bar2.createEl("button", { cls: "mod-cta", text: "在这个目录新建笔记" });
        this.openBtn.disabled = true;
        this.openBtn.addEventListener("click", (e) => {
            if (e && e.preventDefault) e.preventDefault();
            this.pick();
        });
        const close = bar2.createEl("button", { text: "关闭" });
        close.addEventListener("click", () => this.close());

        this.renderPrompt();
        this.previewAnswer();
    }

    renderPrompt() {
        try { this.panel.index.ensure(); } catch (e) { }
        this.prompt = buildDirPrompt(this.panel.index, { withNotes: this.withNotes });
        const payload = this.payload();
        if (this.textEl) this.textEl.value = payload;
        if (this.statEl) {
            this.statEl.setText(
                "目录 " + this.prompt.folders + " 个 · " +
                (this.withNotes ? "含 " + this.prompt.notes + " 篇文章名 · " : "不带文章名 · ") +
                "全文 " + payload.length.toLocaleString("zh-CN") + " 字" +
                (this.article ? " · 含正文" + (this.article.name ? "（" + this.article.name + "）" : "") : "")
            );
        }
        if (this.copyBtn) {
            this.copyBtn.setText(this.article ? "复制提示词 + 结构 + 正文" : "复制提示词 + 结构");
        }
        if (this.answerEl) {
            const tmpl = this.prompt.root ? this.prompt.root + "/分类/子目录" : "分类/子目录";
            this.answerEl.placeholder = "路径: " + tmpl + "\n理由: …";
        }
    }

    /* 复制出去的整段：提示词 + 结构（+ 正文，粘的或从文件选的都一样） */
    payload() {
        const base = this.prompt ? this.prompt.text : "";
        if (!this.article) return base;
        /* 粘进来的正文没有文件名，就别硬写一行「文件名：」空着；
         * 用户已经填了笔记名的话，顺手用它当标题告诉 AI 这是什么。 */
        const name = String(this.article.name || "").trim() ||
            sanitizeNoteName(this.nameEl && this.nameEl.value);
        return base + (name ? "\n\n【我的文章】文件名：" + name : "\n\n【我的文章】") + "\n\n" +
            String(this.article.text || "").replace(/\r\n?/g, "\n").trim();
    }

    /* 正文只有一个来源：bodyEl 那个框。选文件 = 把文件内容填进框里，
     * 于是「粘的」和「选的」在后面复制、落盘两条路上没有区别。 */
    setArticle(a) {
        this.article = a || null;
        this.bodyFrom = a && a.name ? String(a.name) : "";
        if (this.bodyEl) this.bodyEl.value = a ? String(a.text || "") : "";
        /* 笔记名默认就取文件名：省一次输入，也让「AI 建议的目录 + 这篇正文」一步到位 */
        if (a && a.name && this.nameEl && !sanitizeNoteName(this.nameEl.value)) {
            this.nameEl.value = String(a.name).replace(/\.(md|markdown|txt)$/i, "");
        }
        this.syncBody();
        this.renderPrompt();
        this.previewAnswer();
    }

    /* 在框里敲/粘：文件名保持（若来自文件），字数与提示即时刷新 */
    onBodyInput() {
        const text = this.bodyEl ? String(this.bodyEl.value || "") : "";
        if (!text.trim()) this.bodyFrom = "";
        this.article = text.trim() ? { name: this.bodyFrom, text } : null;
        /* 粘过来的文章正文第一行通常就是 `# 标题` —— 顺手拿来当笔记名，
         * 省掉最后一步还要自己想个名字（用户自己已经填了就不动）。 */
        if (this.bodyFrom === "" && this.nameEl && !sanitizeNoteName(this.nameEl.value)) {
            const h1 = /^#[ \t]+(.+)$/m.exec(text.slice(0, 800));
            if (h1) this.nameEl.value = sanitizeNoteName(h1[1]) || "";
        }
        this.syncBody();
        this.renderPrompt();
        this.previewAnswer();
    }

    /* 正文框上方那行小字：「还没粘」/「1,234 字」；空的时候「清空」也别占位 */
    syncBody() {
        const text = this.bodyEl ? String(this.bodyEl.value || "") : "";
        const n = text.trim().length;
        if (this.bodyStatEl) {
            this.bodyStatEl.setText(!n
                ? "还没粘：只建一篇空模板"
                : (this.bodyFrom ? this.bodyFrom + " · " : "") + n.toLocaleString("zh-CN") + " 字");
        }
        if (this.clearBodyBtn) this.clearBodyBtn.style.display = n ? "" : "none";
    }

    readArticleFile() {
        const f = this.fileInput && this.fileInput.files && this.fileInput.files[0];
        if (!f) return;
        if (!/\.(md|markdown|txt)$/i.test(String(f.name || ""))) {
            new obsidian_1.Notice("只收 .md / .markdown / .txt，一次一个文件");
            return;
        }
        const done = (text) => {
            /* 框里已经有粘好的内容时，选文件会把它覆盖掉 —— 说一声，别静默替换 */
            if (this.bodyEl && String(this.bodyEl.value || "").trim()) {
                new obsidian_1.Notice("已用「" + String(f.name || "文件") + "」替换正文框里原有的内容");
            }
            this.setArticle({ name: String(f.name || "文章.md"), text: String(text || "") });
        };
        const fail = () => new obsidian_1.Notice("读不了这个文件，换个编码试试");
        try {
            if (typeof FileReader === "function") {
                const fr = new FileReader();
                fr.onload = () => done(fr.result);
                fr.onerror = fail;
                fr.readAsText(f, "utf-8");
                return;
            }
        } catch (e) { }
        if (typeof f.text === "function") f.text().then(done, fail);
        else fail();
    }

    /* 解析当前粘进来的回答；没有路径就返回 null（按钮保持禁用） */
    suggested() {
        const text = (this.answerEl && this.answerEl.value) || "";
        const p = parseSuggestedDir(text, this.panel.index.roots);
        if (!p.path) return null;
        const dirs = this.indexDirs();
        /* AI 的写法先对回库里的真名，再判断存不存在 */
        const fixed = resolveDirAgainst(p.path, dirs);
        const path = fixed.path || p.path;
        const root = String(this.panel.index.roots[0] || "");
        const rel = root && path.indexOf(root + "/") === 0 ? path.slice(root.length + 1) : path;
        return { path, rel, isFile: p.isFile, exists: this.dirExists(path, dirs), fixes: fixed.fixes };
    }

    /* 索引里出现过的所有目录（含各级父目录），相对库根的完整路径。
     * 弹窗开着的时候每次输入都会问一次（previewAnswer），所以缓存一份：
     * 768 篇走三遍父目录不算贵，但没必要一个字算一遍。 */
    indexDirs() {
        if (this._dirsCache) return this._dirsCache;
        const all = new Set();
        for (const it of this.panel.index.items) {
            let d = it.dirRel;
            while (d) {
                all.add(d);
                const cut = d.lastIndexOf("/");
                d = cut < 0 ? "" : d.slice(0, cut);
            }
        }
        this._dirsCache = all;
        return all;
    }

    /* 目录在不在库里：先问 vault（真机有目录对象），再用索引里的目录前缀兜底（测试/未落盘的目录） */
    dirExists(path, dirs) {
        const vault = this.app.vault;
        try {
            if (vault && typeof vault.getAbstractFileByPath === "function" && vault.getAbstractFileByPath(path)) return true;
        } catch (e) { }
        return (dirs || this.indexDirs()).has(path);
    }

    previewAnswer() {
        const s = this.suggested();
        if (!s) {
            if (this.resultEl) {
                this.resultEl.setText("还没识别到路径。把 AI 的回答整段粘进来，或直接写一行「路径: 分类/子目录」。");
                this.resultEl.removeClass("is-ok");
                this.resultEl.removeClass("is-new");
            }
            /* 吸底那行的提示要跟着变：按钮为什么点不了，得写在按钮旁边 */
            if (this.footHintEl) {
                this.footHintEl.setText("先做左边两步：复制提示词去问 AI，再把「路径:」粘回来");
                this.footHintEl.removeClass("is-ok");
                this.footHintEl.removeClass("is-new");
            }
            if (this.openBtn) this.openBtn.disabled = true;
            return;
        }
        const notes = [s.exists ? "已存在" : "新目录，新建时会自动创建"];
        /* 写法被纠正过就说清楚，别让人以为库里真有个带空格的目录 */
        if (s.fixes && s.fixes.length) {
            notes.push("按库里写法纠正：" + s.fixes.map((f) => f.from + " → " + f.to).join("，"));
        }
        if (s.isFile) notes.push("AI 给的是文件路径，已取它所在目录");
        if (this.article) notes.push("正文用 " + (this.article.name || "粘贴的内容"));
        this.resultEl.setText("→ 目标目录：" + (s.rel || s.path) + "（" + notes.join("；") + "）");
        this.resultEl.removeClass("is-ok");
        this.resultEl.removeClass("is-new");
        this.resultEl.addClass(s.exists ? "is-ok" : "is-new");
        /* 右栏写名字的时候眼睛不在左栏，所以落点再说一遍（短的，只到目录） */
        if (this.footHintEl) {
            this.footHintEl.setText("→ " + (s.rel || s.path) + (s.exists ? "" : "（新目录）"));
            this.footHintEl.removeClass("is-ok");
            this.footHintEl.removeClass("is-new");
            this.footHintEl.addClass(s.exists ? "is-ok" : "is-new");
        }
        if (this.openBtn) this.openBtn.disabled = false;
    }

    async pick() {
        const s = this.suggested();
        if (!s) { new obsidian_1.Notice("先粘回 AI 给出的路径"); return; }
        const name = sanitizeNoteName(this.nameEl && this.nameEl.value);
        if (!name) {
            new obsidian_1.Notice("先写个笔记名");
            if (this.resultEl) this.resultEl.setText("↑ 还差一个笔记名：右栏「3 起个名字」那里写了再按回车。");
            if (this.nameEl && this.nameEl.focus) this.nameEl.focus();
            return;
        }
        if (this.openBtn) { this.openBtn.disabled = true; this.openBtn.setText("创建中…"); }
        try {
            const content = this.article
                ? buildImportedNote(this.article.text, name, new Date(), this.panel.plugin.tokenOpts())
                : undefined;
            await this.panel.createNoteAt(s.path, name, content);
            this.close();
        } catch (e) {
            const msg = e && e.message ? e.message : String(e);
            new obsidian_1.Notice("创建失败：" + msg);
            if (this.resultEl) this.resultEl.setText("创建失败：" + msg);
        } finally {
            if (this.openBtn) { this.openBtn.disabled = false; this.openBtn.setText("在这个目录新建笔记"); }
        }
    }

    copy(text, msg) {
        const done = (ok) => new obsidian_1.Notice(ok ? (msg || "已复制，贴到网页版 AI 里") : "复制失败，请手动全选复制");
        try {
            if (typeof navigator !== "undefined" && navigator && navigator.clipboard && navigator.clipboard.writeText) {
                const p = navigator.clipboard.writeText(text);
                if (p && typeof p.then === "function") p.then(() => done(true), () => done(false));
                else done(true);
                return;
            }
        } catch (e) { }
        done(false);
    }

    onClose() { this.contentEl.empty(); }
}

class DeleteConfirmModal extends obsidian_1.Modal {
    constructor(app, opts) {
        super(app);
        this.opts = opts || {};
        this.confirmBtn = null;
    }

    onOpen() {
        const { contentEl, modalEl } = this;
        const o = this.opts;
        const stats = o.stats || { md: 0, other: 0, total: 0 };
        if (modalEl && modalEl.addClass) modalEl.addClass("qf-confirm-modal");
        contentEl.empty();
        contentEl.addClass("qf-confirm");
        contentEl.createEl("h3", { text: o.title || "确认删除" });

        const pathLine = contentEl.createEl("p", { cls: "qf-confirm-path" });
        pathLine.createEl("code", { text: o.path });

        const bits = [];
        if (stats.md) bits.push(stats.md + " 篇笔记（.md）");
        if (stats.other) bits.push(stats.other + " 个附件");
        contentEl.createEl("p", {
            cls: "qf-confirm-what",
            text: "将删除" + (o.kind === "folder" ? "整个目录" : "这个文件") +
                (bits.length ? "：" + bits.join(" + ") : ""),
        });

        contentEl.createEl("div", {
            cls: "qf-confirm-warn",
            text: "⚠️ 会连同目录里的 files/（附件 + metadata.json）一起删掉，Obsidian 里没有撤销。文件进系统回收站，需要时去回收站找回。",
        });

        const bar = contentEl.createDiv({ cls: "qf-confirm-btns" });
        const cancel = bar.createEl("button", { text: "取消" });
        cancel.addEventListener("click", (e) => {
            if (e && e.preventDefault) e.preventDefault();
            this.close();
        });
        const ok = (this.confirmBtn = bar.createEl("button", { cls: "mod-warning", text: "删除" }));
        ok.title = "删了就没了（进回收站）";
        ok.addEventListener("click", async (e) => {
            if (e && e.preventDefault) e.preventDefault();
            this.close();
            if (typeof o.onConfirm === "function") await o.onConfirm();
        });
    }

    onClose() {
        this.contentEl.empty();
    }
}

/* ---------------- 格式校验报告 ----------------
 * 只报告，不改数据：列出「哪篇、哪个键、为什么不合规」。
 * 超长单独一段（写得太长 ≠ 格式坏），并且排在最后，免得把真问题淹了。 */

class FormatReportModal extends obsidian_1.Modal {
    constructor(app, report) {
        super(app);
        this.report = report || { rows: [], totals: { missing: 0, empty: 0, fail: 0, warn: 0 }, bad: 0, scanned: 0 };
        this.closeBtn = null;
    }

    onOpen() {
        const { contentEl, modalEl } = this;
        const r = this.report;
        if (modalEl && modalEl.addClass) modalEl.addClass("qf-report-modal");
        contentEl.empty();
        contentEl.addClass("qf-report");
        contentEl.createEl("h3", { text: "元数据格式校验" });

        const t = r.totals;
        contentEl.createEl("p", {
            cls: "qf-report-sum",
            text: "巡检 " + r.scanned + " 篇 · 有问题 " + r.bad + " 篇" +
                "（缺键 " + t.missing + " / 空值 " + t.empty + " / 格式错 " + t.fail +
                " / 超长 " + t.warn + " / 未知键 " + (t.unknown || 0) + "）",
        });
        contentEl.createEl("p", {
            cls: "setting-item-description",
            text: "14 键 = status、visibility、updated、token_count + 10 个 AI_ 字段。纯本地正则，不调用 AI、不改文件。超长只提示，不算「格式错」；未知键是「多出来的、插件不认识的键」，同样不算格式错。",
        });

        if (!r.rows.length) {
            contentEl.createEl("div", { cls: "qf-report-empty", text: "全部合规，没有要处理的。" });
        }

        const list = contentEl.createDiv({ cls: "qf-report-list" });
        for (const row of r.rows) {
            const box = list.createDiv({ cls: "qf-report-item" });
            const head = box.createDiv({ cls: "qf-report-path" });
            const link = head.createEl("a", { text: row.item.rel });
            link.addEventListener("click", (e) => {
                if (e && e.preventDefault) e.preventDefault();
                try {
                    if (!openNoteFile(this.app, row.item, false)) this.app.workspace.openLinkText(row.item.path, "", false);
                } catch (err) { }
            });
            const issue = row.issues;
            const line = (tag, cls, items, render) => {
                if (!items || !items.length) return;
                const wrap = box.createDiv({ cls: "qf-report-line " + cls });
                wrap.createSpan({ cls: "qf-report-tag", text: tag });
                wrap.createSpan({ cls: "qf-report-body", text: items.map(render).join("；") });
            };
            line("缺键", "is-missing", issue.missing, (k) => k);
            line("空值", "is-empty", issue.empty, (k) => k);
            line("格式错", "is-fail", issue.fail, (x) => x.key + "（" + x.why + "）");
            line("超长", "is-warn", issue.warn, (x) => x.key + "（" + x.why + "）");
            line("未知键", "is-unknown", issue.unknown,
                (x) => (x.near ? x.key + "（是不是 " + x.near + "？）" : x.key + "（插件不认这个键）"));
        }

        const bar = contentEl.createDiv({ cls: "qf-report-btns" });
        const copy = bar.createEl("button", { text: "复制报告" });
        copy.addEventListener("click", (e) => {
            if (e && e.preventDefault) e.preventDefault();
            try {
                navigator.clipboard.writeText(this.reportText());
                new obsidian_1.Notice("报告已复制");
            } catch (err) { new obsidian_1.Notice("复制失败"); }
        });
        const close = (this.closeBtn = bar.createEl("button", { cls: "mod-cta", text: "关闭" }));
        close.addEventListener("click", (e) => {
            if (e && e.preventDefault) e.preventDefault();
            this.close();
        });
    }

    reportText() {
        const lines = [];
        for (const row of this.report.rows) {
            const parts = [];
            const i = row.issues;
            if (i.missing.length) parts.push("缺键: " + i.missing.join(","));
            if (i.empty.length) parts.push("空值: " + i.empty.join(","));
            if (i.fail.length) parts.push("格式错: " + i.fail.map((x) => x.key + "(" + x.why + ")").join(","));
            if (i.warn.length) parts.push("超长: " + i.warn.map((x) => x.key + "(" + x.why + ")").join(","));
            if (i.unknown && i.unknown.length) {
                parts.push("未知键: " + i.unknown.map((x) => (x.near ? x.key + "(疑似" + x.near + ")" : x.key)).join(","));
            }
            lines.push(row.item.rel + "\t" + parts.join(" | "));
        }
        return lines.join("\n");
    }

    onClose() {
        this.contentEl.empty();
    }
}

/* ---------------- 左侧栏视图 ---------------- */

class FilesDiyView extends obsidian_1.ItemView {
    constructor(leaf, plugin) {
        super(leaf);
        this.plugin = plugin;
        this.panel = null;
    }

    getViewType() { return VIEW_TYPE; }
    getDisplayText() { return "files-diy"; }
    getIcon() { return "folder-tree"; }

    async onOpen() {
        this.contentEl.empty();
        this.contentEl.addClass("qf-view-content");
        this.panel = new FinderPanel({
            app: this.app,
            plugin: this.plugin,
            containerEl: this.contentEl,
            compact: true,
        });
        this.panel.onEscape = () => {
            try { this.app.workspace.focus() ; } catch (e) { }
            try { this.app.workspace.setActiveLeaf(this.leaf, { focus: true }); } catch (e) { }
        };
        this.panel.mount();
    }

    async onClose() {
        if (this.panel) {
            this.panel.destroy();
            this.panel = null;
        }
        this.contentEl.empty();
    }
}

/* ---------------- 弹窗（保留：命令面板里快速搜一次就关） ---------------- */

class FilesDiyModal extends obsidian_1.Modal {
    constructor(app, plugin) {
        super(app);
        this.plugin = plugin;
        this.panel = null;
    }

    onOpen() {
        const { contentEl, modalEl } = this;
        modalEl.addClass("qf-modal");
        contentEl.empty();
        contentEl.addClass("qf-container");
        this.panel = new FinderPanel({
            app: this.app,
            plugin: this.plugin,
            containerEl: contentEl,
            compact: false,
        });
        this.panel.onEscape = () => this.close();
        this.panel.mount();
        window.setTimeout(() => { if (this.panel) this.panel.focus(); }, 0);
    }

    onClose() {
        if (this.panel) {
            this.panel.destroy();
            this.panel = null;
        }
        this.contentEl.empty();
    }
}

/* ---------------- 设置 ---------------- */

class FilesDiySettingTab extends obsidian_1.PluginSettingTab {
    constructor(app, plugin) {
        super(app, plugin);
        this.plugin = plugin;
    }

    display() {
        const { containerEl } = this;
        containerEl.empty();
        containerEl.createEl("h3", { text: "files-diy" });

        new obsidian_1.Setting(containerEl)
            .setName("白名单目录（自治范围）")
            .setDesc("只有「库根下的这些目录」会被索引和展示，每行一个（相对库根）。其他文件夹、库根散文件一概不看。建议只留一个自建的系统目录。")
            .addTextArea((t) => {
                t.setPlaceholder(DEFAULT_WHITELIST[0])
                    .setValue((this.plugin.settings.whitelist || []).join("\n"))
                    .onChange(async (v) => {
                        this.plugin.settings.whitelist = normalizeWhitelist(v);
                        await this.plugin.saveSettings();
                        this.plugin.index.markDirty();
                        this.plugin.index.ensure();
                        this.plugin.refreshViews();
                    });
                t.inputEl.rows = 3;
            });

        new obsidian_1.Setting(containerEl)
            .setName("启动时打开左侧面板")
            .setDesc("在左侧栏「文件」旁边常驻一个干净的目录树。关掉后可以从命令面板或侧栏图标手动打开。")
            .addToggle((t) => t
                .setValue(!!this.plugin.settings.autoOpenPanel)
                .onChange(async (v) => {
                    this.plugin.settings.autoOpenPanel = v;
                    await this.plugin.saveSettings();
                }));

        new obsidian_1.Setting(containerEl)
            .setName("默认展开层数")
            .setDesc("首次使用时展开到第几层（之后记住你手动展开的状态）。0 = 全部折叠。")
            .addSlider((s) => s
                .setLimits(0, 4, 1)
                .setValue(Number(this.plugin.settings.defaultExpandDepth) || 0)
                .setDynamicTooltip()
                .onChange(async (v) => {
                    this.plugin.settings.defaultExpandDepth = v;
                    await this.plugin.saveSettings();
                }));

        new obsidian_1.Setting(containerEl)
            .setName("显示状态灯")
            .setDesc("笔记名左侧的颜色点，只表示进度：绿 = done，红 = undone。公开性与时效走右侧的行尾标记。")
            .addToggle((t) => t
                .setValue(this.plugin.settings.showStatusDot !== false)
                .onChange(async (v) => {
                    this.plugin.settings.showStatusDot = v;
                    await this.plugin.saveSettings();
                    this.plugin.refreshViews();
                }));

        new obsidian_1.Setting(containerEl)
            .setName("显示元数据标记")
            .setDesc("笔记行尾的时效文字（可用 / 部分可用 / 不可用）。私密不再单独画方块，改为把整行压到 30% 透明度。")
            .addToggle((t) => t
                .setValue(this.plugin.settings.showMetaFlags !== false)
                .onChange(async (v) => {
                    this.plugin.settings.showMetaFlags = v;
                    await this.plugin.saveSettings();
                    this.plugin.refreshViews();
                }));

        new obsidian_1.Setting(containerEl)
            .setName("时效标签全部显示")
            .setDesc("打开时每行都写「可用」，一眼看全；关闭后只在「部分可用 / 不可用」时显示，版面更安静。")
            .addToggle((t) => t
                .setValue(this.plugin.settings.showFreshAll !== false)
                .onChange(async (v) => {
                    this.plugin.settings.showFreshAll = v;
                    await this.plugin.saveSettings();
                    this.plugin.refreshViews();
                }));

        containerEl.createEl("h4", { text: "元数据（模板 / 格式校验）" });
        containerEl.createEl("p", { cls: "setting-item-description" }).setText(
            "新建笔记按 14 键模板写 frontmatter：status / visibility / updated / token_count 四个工作流键 + 10 个 AI_ 键（留空等生成）。" +
            "格式校验（原「元数据管理」插件的格式巡检）和 token 统计（原 Token 统计插件）都已并入本插件，那两个可以停用。"
        );

        new obsidian_1.Setting(containerEl)
            .setName("格式校验：巡检一次")
            .setDesc("检查白名单内全部笔记的 14 个字段：键在不在、值空不空、格式对不对（路径 / 时间戳 / 取值范围 / 问答结构）、有没有超长。只报告，不调用 AI，不改任何文件。")
            .addButton((b) => b.setButtonText("巡检").onClick(() => this.plugin.openFormatReport()));

        new obsidian_1.Setting(containerEl)
            .setName("模板字段一览")
            .setDesc("与面板筛选、格式校验用的是同一份键表；改模板只改代码里的 NOTE_TEMPLATE_KEYS，避免两处定义打架。")
            .addTextArea((t) => {
                t.setValue(NOTE_TEMPLATE_KEYS.join("\n").replace("{{timestamp}}", "(17 位时间戳)"));
                t.inputEl.rows = 15;
                t.inputEl.readOnly = true;
            });

        containerEl.createEl("h4", { text: "Token 统计" });

        new obsidian_1.Setting(containerEl)
            .setName("自动更新 token_count")
            .setDesc("编辑白名单内的笔记后，按正文重新估算 token_count 并写回 frontmatter（只写已存在的键，不新建字段）。")
            .addToggle((t) => t
                .setValue(!!this.plugin.settings.tokenCountEnabled)
                .onChange(async (v) => {
                    this.plugin.settings.tokenCountEnabled = v;
                    await this.plugin.saveSettings();
                }));

        new obsidian_1.Setting(containerEl)
            .setName("估算倍率")
            .setDesc("统一倍率 = 正文字符数 × 该值（默认 0.55，与原来 Token 统计插件的口径一致，改了这个值请顺手重算一次全库）。")
            .addSlider((s) => s
                .setLimits(10, 200, 5)
                .setValue(Math.round((Number(this.plugin.settings.tokenUnifiedFactor) || 0.55) * 100))
                .setDynamicTooltip()
                .onChange(async (v) => {
                    this.plugin.settings.tokenUnifiedFactor = v / 100;
                    await this.plugin.saveSettings();
                }));

        new obsidian_1.Setting(containerEl)
            .setName("防抖延迟（秒）")
            .setDesc("停止编辑多久后重算。太短会在打字时反复写盘，太长则数字更新滞后。")
            .addSlider((s) => s
                .setLimits(1, 30, 1)
                .setValue(Math.round((Number(this.plugin.settings.tokenDebounceMs) || 5000) / 1000))
                .setDynamicTooltip()
                .onChange(async (v) => {
                    this.plugin.settings.tokenDebounceMs = v * 1000;
                    await this.plugin.saveSettings();
                }));

        new obsidian_1.Setting(containerEl)
            .setName("重算全库")
            .setDesc("按当前倍率把白名单内所有笔记的 token_count 重算一遍（换倍率、或从旧插件迁过来之后用）。")
            .addButton((b) => b.setButtonText("重算").onClick(() => this.plugin.recountAllTokens()));

        containerEl.createEl("h4", { text: "待完成进度" });
        new obsidian_1.Setting(containerEl)
            .setName("搁置阈值（天）")
            .setDesc("筛「未完成」时，状态条会把 updated 早于这么多天的笔记算作搁置（原「待完成工作台」的阈值）。")
            .addSlider((s) => s
                .setLimits(30, 365, 5)
                .setValue(Number(this.plugin.settings.staleDays) || 90)
                .setDynamicTooltip()
                .onChange(async (v) => {
                    this.plugin.settings.staleDays = v;
                    await this.plugin.saveSettings();
                    this.plugin.refreshViews();
                }));

        containerEl.createEl("h4", { text: "第二行补充信息" });
        containerEl.createEl("p", { cls: "setting-item-description" }).setText(
            "勾选后笔记行变成两行：第一行只有名字 + 时效，第二行放这些内容，不点进去也能知道这篇在讲什么。" +
            "这三项**只会在第二行**，哪怕只开了一项、元数据不全，也不会挤回第一行。" +
            "第二行会占宽度，建议把左侧面板拉宽一些（拖分隔条）。三个都关时回到默认的单行：状态灯 + 私密透明度 + 时效三档。"
        );

        new obsidian_1.Setting(containerEl)
            .setName("显示 AI_title")
            .setDesc("frontmatter 里的 AI_title。《A》《B》《C》这种多标题写法会把**每个都列出来**（用 · 分隔）；" +
                "和笔记名完全一样的那个自动跳过，不占地方。")
            .addToggle((t) => t
                .setValue(!!this.plugin.settings.showAiTitle)
                .onChange(async (v) => {
                    this.plugin.settings.showAiTitle = v;
                    await this.plugin.saveSettings();
                    this.plugin.refreshViews();
                }));

        new obsidian_1.Setting(containerEl)
            .setName("显示 AI_tags")
            .setDesc("frontmatter 里的 AI_tags，最多显示 2 个（写成 #标签）；完整列表在悬停提示里。")
            .addToggle((t) => t
                .setValue(!!this.plugin.settings.showAiTags)
                .onChange(async (v) => {
                    this.plugin.settings.showAiTags = v;
                    await this.plugin.saveSettings();
                    this.plugin.refreshViews();
                }));

        new obsidian_1.Setting(containerEl)
            .setName("显示更新时间")
            .setDesc("frontmatter 里的 updated（17 位时间戳，显示成 2026-12-08；没有就用文件修改时间）。" +
                "和其他两项一样只在第二行出现。")
            .addToggle((t) => t
                .setValue(!!this.plugin.settings.showUpdated)
                .onChange(async (v) => {
                    this.plugin.settings.showUpdated = v;
                    await this.plugin.saveSettings();
                    this.plugin.refreshViews();
                }));

        new obsidian_1.Setting(containerEl)
            .setName("拼音首字母搜索")
            .setDesc("关闭后只按标题字面匹配（输入分类首字母就找不到了）。")
            .addToggle((t) => t
                .setValue(!!this.plugin.settings.pinyinEnabled)
                .onChange(async (v) => {
                    this.plugin.settings.pinyinEnabled = v;
                    await this.plugin.saveSettings();
                    this.plugin.refreshViews();
                }));

        new obsidian_1.Setting(containerEl)
            .setName("未完成笔记加权")
            .setDesc("搜索时把 status: undone 的笔记略微提前，并在空输入时不额外显示。")
            .addToggle((t) => t
                .setValue(!!this.plugin.settings.markUndone)
                .onChange(async (v) => {
                    this.plugin.settings.markUndone = v;
                    await this.plugin.saveSettings();
                }));

        containerEl.createEl("h4", { text: "查询语法" });
        containerEl.createEl("p", { cls: "setting-item-description" }).setText(
            "空格分隔 = AND；如 fxdl（拼音首字母）、反向代理（字面）、/网络（目录）、#homelab（标签）、@undone（状态）、@缺元（AI 元数据缺项）。"
        );
        containerEl.createEl("p", { cls: "setting-item-description" }).setText(
            "条件不会切到另一个「结果列表页」，而是在目录树上剪枝：没命中的目录整段收起来，命中的笔记还在原来的分类下面，目录右侧给出「命中/总数」。"
        );
    }
}

/* ---------------- 插件入口 ---------------- */

class FilesDiyPlugin extends obsidian_1.Plugin {
    async onload() {
        await this.loadSettings();
        this.index = new FilesDiyIndex(this);
        this._refreshTimer = 0;
        /* Token 统计的运行态（原 char-count-updater 那套防抖/自写标记） */
        this._tokenTimers = new Map();
        this._selfWrites = new Map();
        this._tokenBusy = false;

        this.registerView(VIEW_TYPE, (leaf) => new FilesDiyView(leaf, this));

        // 拼音表预热（不阻塞启动）
        ensurePinyin(this.app, this.manifest.dir);

        this.addCommand({
            id: "open-panel",
            name: "打开 files-diy 面板（左侧栏）",
            callback: () => this.activateView(true),
        });
        this.addCommand({
            id: "open",
            name: "files-diy（弹窗）",
            callback: () => new FilesDiyModal(this.app, this).open(),
        });
        this.addCommand({
            id: "rebuild",
            name: "重建搜索索引",
            callback: () => {
                this.index.markDirty();
                this.index.ensure();
                this.refreshViews();
                new obsidian_1.Notice("索引已重建：" + this.index.items.length + " 篇笔记");
            },
        });
        this.addCommand({
            id: "new-note",
            name: "新建笔记（在面板当前选中的目录下）",
            callback: () => this.newNoteFromCommand(),
        });
        /* 让 AI 建议目录：只生成可复制文本 + 解析回填，插件本身不联网 */
        this.addCommand({
            id: "ai-suggest-dir",
            name: "新建笔记：让 AI 建议目录（复制结构与提示词）",
            callback: () => this.aiSuggestFromCommand(),
        });
        /* 元数据格式校验：原 metadata-ai 的「格式巡检」并入，纯本地正则，不调用 AI */
        this.addCommand({
            id: "format-report",
            name: "元数据格式校验：巡检白名单内全部笔记（14 键）",
            callback: () => this.openFormatReport(),
        });
        /* Token 统计：原 char-count-updater 并入 */
        this.addCommand({
            id: "token-recount-all",
            name: "Token 统计：重算白名单内全部笔记的 token_count",
            callback: () => this.recountAllTokens(),
        });

        // 侧栏图标：默认关（用户明确不要，只留左侧面板 tab）
        if (this.settings.ribbonIcon) {
            const ribbonEl = this.addRibbonIcon("folder-tree", "files-diy 面板", () => this.activateView(true));
            ribbonEl.addClass("xyblue135-ribbon", "xyblue135-ai");
        }

        // 文件 / frontmatter 变化 -> 防抖刷新面板
        const dirty = () => {
            this.index.markDirty();
            this.scheduleRefresh();
        };
        this.registerEvent(this.app.vault.on("create", dirty));
        this.registerEvent(this.app.vault.on("delete", dirty));
        this.registerEvent(this.app.vault.on("rename", dirty));
        this.registerEvent(this.app.vault.on("modify", dirty));
        this.registerEvent(this.app.metadataCache.on("changed", dirty));

        /* Token 统计：只在「自己的白名单笔记被改」时重算，并且跳过插件自己写盘引起的那一次 */
        const onWrite = (file) => {
            if (!this.isManaged(file)) return;
            if (this.consumeSelfWrite(file.path)) return;
            this.scheduleTokenUpdate(file);
        };
        this.registerEvent(this.app.vault.on("modify", onWrite));
        this.registerEvent(this.app.vault.on("create", onWrite));
        this.registerEvent(this.app.vault.on("rename", onWrite));

        this.addSettingTab(new FilesDiySettingTab(this.app, this));

        this.app.workspace.onLayoutReady(() => {
            if (!this.settings.autoOpenPanel) return;
            if (this.app.workspace.getLeavesOfType(VIEW_TYPE).length) return;   // 布局里已有，Obsidian 自己恢复
            Promise.resolve(this.activateView(true)).catch((e) => console.warn("[files-diy] 打开面板失败", e));
        });
    }

    onunload() {
        if (this._refreshTimer) window.clearTimeout(this._refreshTimer);
        /* 还没落盘的「最近打开」别丢：卸载时补一次 */
        if (this._recentTimer) {
            window.clearTimeout(this._recentTimer);
            this._recentTimer = null;
            Promise.resolve(this.saveSettings()).catch(() => { });
        }
        for (const timer of (this._tokenTimers || new Map()).values()) window.clearTimeout(timer);
        if (this._tokenTimers) this._tokenTimers.clear();
        if (this._selfWrites) this._selfWrites.clear();
        this.app.workspace.detachLeavesOfType(VIEW_TYPE);
        this.index = null;
    }

    /* 「最近打开」记账：只存 path + 时间戳，最新的在前，最多 RECENT_MAX 条 ——
     * 这是「浏览记录」，不是笔记元数据，绝不写进笔记或 frontmatter。
     * 600ms 防抖写盘：连着点几篇只会存一次 data.json。 */
    recordRecent(pathOrFile) {
        const path = typeof pathOrFile === "string" ? pathOrFile : (pathOrFile && pathOrFile.path);
        if (!path) return;
        const list = Array.isArray(this.settings.recentNotes) ? this.settings.recentNotes : [];
        const next = [{ path, t: Date.now() }];
        for (const r of list) {
            if (!r || !r.path || r.path === path) continue;
            next.push({ path: r.path, t: Number(r.t) || 0 });
            if (next.length >= RECENT_MAX) break;
        }
        this.settings.recentNotes = next;
        if (this._recentTimer) window.clearTimeout(this._recentTimer);
        this._recentTimer = window.setTimeout(() => {
            this._recentTimer = null;
            Promise.resolve(this.saveSettings()).catch(() => { });
        }, 600);
    }

    scheduleRefresh() {
        if (this._refreshTimer) window.clearTimeout(this._refreshTimer);
        this._refreshTimer = window.setTimeout(() => this.refreshViews(), 900);
    }

    refreshViews() {
        for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
            const v = leaf.view;
            if (v && v.panel) v.panel.refresh();
        }
    }

    /* 打开（或聚焦）左侧栏里的面板。
     * 关键：绝不能用 getLeftLeaf(false) —— 有些版本它会返回「文件」那个 leaf，
     * setViewState 直接把文件浏览器吃掉。优先 ensureSideLeaf（有则复用、无则新建），
     * 退路是 getLeftLeaf(true)（强制新建），且拿到非空 leaf 就放弃，不碰别人的视图。 */
    async activateView(reveal) {
        const ws = this.app.workspace;
        let leaf = ws.getLeavesOfType(VIEW_TYPE)[0];
        if (!leaf) {
            if (typeof ws.ensureSideLeaf === "function") {
                try {
                    const l = await ws.ensureSideLeaf(VIEW_TYPE, "left", { active: true, reveal: reveal !== false });
                    if (l) return l;
                } catch (e) { /* 老版本没有这个方法，走下面的退路 */ }
            }
            leaf = ws.getLeftLeaf(true);
            if (!leaf) return null;
            const cur = leaf.view && leaf.view.getViewType ? leaf.view.getViewType() : "";
            if (cur && cur !== VIEW_TYPE && cur !== "empty") return null;   // 被别的视图占着，不动它
            await leaf.setViewState({ type: VIEW_TYPE, active: true });
        }
        if (reveal !== false) ws.revealLeaf(leaf);
        return leaf;
    }

    /* 命令面板入口：先确保面板开着，再把新建条展开 */
    async newNoteFromCommand() {
        const leaf = await this.activateView(true);
        const view = leaf && leaf.view;
        if (view && view.panel) view.panel.openNewBar();
    }

    /* 命令面板入口：让 AI 建议目录（面板没开也能用，模态本身不依赖面板可见） */
    async aiSuggestFromCommand() {
        const leaf = await this.activateView(true);
        const view = leaf && leaf.view;
        if (view && view.panel) view.panel.openAiSuggest();
        else new obsidian_1.Notice("先打开 files-diy 面板再试");
    }

    /* ==================== 元数据格式校验 ==================== */

    openFormatReport() {
        this.index.markDirty();
        this.index.ensure();
        const report = this.buildFormatReport();
        const modal = new FormatReportModal(this.app, report);
        this.lastFormatModal = modal;
        modal.open();
        return report;
    }

    /* 汇总：逐篇看 item.format（建索引时就算好了，和 @格式 筛选用的是同一份结果） */
    buildFormatReport() {
        this.index.ensure();
        const rows = [];
        const totals = { missing: 0, empty: 0, fail: 0, warn: 0, unknown: 0 };
        let bad = 0;
        for (const item of this.index.items) {
            const f = item.format;
            if (!f) continue;
            const unknown = (f.unknown || []).length;
            const n = f.missing.length + f.empty.length + f.fail.length + f.warn.length + unknown;
            if (!n) continue;
            if (hasFormatProblem(f)) bad += 1;
            totals.missing += f.missing.length;
            totals.empty += f.empty.length;
            totals.fail += f.fail.length;
            totals.warn += f.warn.length;
            totals.unknown += unknown;
            rows.push({ item, issues: f });
        }
        return { rows, totals, bad, scanned: this.index.items.length };
    }

    /* ==================== Token 统计（原 char-count-updater 并入） ==================== */

    tokenOpts() {
        const s = this.settings;
        return {
            split: !!s.tokenSplitMode,
            unified: Number(s.tokenUnifiedFactor) || 0,
            cn: Number(s.tokenCnFactor) || 0,
            en: Number(s.tokenEnFactor) || 0,
        };
    }

    /* 只管白名单里的 md —— 和索引 / 面板是同一个范围，不会去动自治系统外面的文件 */
    isManaged(file) {
        return !!(file && file.extension === "md" && pathInWhitelist(file.path, this.settings.whitelist));
    }

    markSelfWrite(path) {
        this._selfWrites.set(path, Date.now() + 5000);
    }

    consumeSelfWrite(path) {
        const until = this._selfWrites.get(path);
        if (!until) return false;
        this._selfWrites.delete(path);
        return Date.now() <= until;
    }

    /* 防抖：停止编辑 N 秒后才算，避免每敲一个字就 processFrontMatter 一次 */
    scheduleTokenUpdate(file) {
        if (!this.settings.tokenCountEnabled) return;
        const prev = this._tokenTimers.get(file.path);
        if (prev) window.clearTimeout(prev);
        const delay = Math.max(250, Number(this.settings.tokenDebounceMs) || 5000);
        const timer = window.setTimeout(() => {
            this._tokenTimers.delete(file.path);
            void this.recountFile(file);
        }, delay);
        this._tokenTimers.set(file.path, timer);
    }

    async readText(file) {
        const vault = this.app.vault;
        try {
            if (typeof vault.cachedRead === "function") return await vault.cachedRead(file);
            return await vault.read(file);
        } catch (e) {
            return "";
        }
    }

    /* 重算一篇：值没变就不写（写盘会触发一轮 modify，白白刷面板）
     * 写盘用「只替换 token_count 那一行」的文字改动，不用 processFrontMatter ——
     * 后者会把整段 YAML 重新序列化，块标量（AI_qa / AI_take）和空值写法都可能被改写。
     * 这里除了那一行的数字，文件里一个字节都不动。 */
    async recountFile(file) {
        const vault = this.app.vault;
        if (typeof vault.modify !== "function") return false;
        if (!this.isManaged(file)) return false;
        const text = await this.readText(file);
        const src = String(text || "");
        const m = /^(---[ \t]*\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))/.exec(src);
        if (!m) return false;                             // 没有 frontmatter 的不碰
        const open = m[1];
        const head = m[2];
        const close = m[3];
        const rest = src.slice(m[0].length);              // 正文原样接回去，少一个字都不行
        const line = /^([ \t]*token_count[ \t]*:[ \t]*)(\d+)[ \t]*$/m.exec(head);
        if (!line) return false;                          // 键不存在就不新建字段
        const want = estimateTokens(analyzeBody(splitFrontmatter(text).body), this.tokenOpts());
        if (Number(line[2]) === want) return false;
        const newHead = head.replace(/^([ \t]*token_count[ \t]*:[ \t]*)([^\r\n]*)$/m, (s, pre) => pre + want);
        this.markSelfWrite(file.path);
        try {
            await vault.modify(file, open + newHead + close + rest);
            return true;
        } catch (e) {
            this._selfWrites.delete(file.path);
            console.warn("[files-diy] 写 token_count 失败", file.path, e);
            return false;
        }
    }

    /* 命令：全量重算一次（换了倍率之后用） */
    async recountAllTokens() {
        if (this._tokenBusy) { new obsidian_1.Notice("还在算，等这一轮跑完"); return; }
        this._tokenBusy = true;
        const files = this.app.vault.getMarkdownFiles().filter((f) => this.isManaged(f));
        let changed = 0;
        try {
            for (const file of files) {
                if (await this.recountFile(file)) changed += 1;
            }
        } finally {
            this._tokenBusy = false;
        }
        new obsidian_1.Notice("Token 统计：检查 " + files.length + " 篇，更新 " + changed + " 篇");
        this.index.markDirty();
        this.refreshViews();
        return { scanned: files.length, changed };
    }

    async loadSettings() {
        const loaded = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
        /* 旧版只有一个「搜索范围」rootFolder，现在换成白名单数组。
         * 迁移一次：老值非空就当成唯一白名单项；老值是死的 my_blog/00_docs 就丢掉用默认。 */
        if (!Array.isArray(loaded.whitelist) || !loaded.whitelist.length) {
            const legacy = String(loaded.rootFolder || "").trim().replace(/^\/+|\/+$/g, "");
            loaded.whitelist = legacy && legacy !== "my_blog/00_docs" ? [legacy] : DEFAULT_WHITELIST.slice();
        }
        delete loaded.rootFolder;
        /* 浏览记录：老库没有这个键；data.json 里被手改坏了就当空表，别让它把面板带崩 */
        if (!Array.isArray(loaded.recentNotes)) loaded.recentNotes = [];
        this.settings = loaded;
    }

    async saveSettings() {
        await this.saveData(this.settings);
    }
}

module.exports = FilesDiyPlugin;
/* 供离线测试与预览脚本复用（Obsidian 只用上面的类，不看这些） */
module.exports.FinderPanel = FinderPanel;
module.exports.FilesDiyIndex = FilesDiyIndex;
module.exports.openNoteFile = openNoteFile;
module.exports.normalizeFreshness = normalizeFreshness;
module.exports.FRESH_LABEL = FRESH_LABEL;
module.exports.PRESETS = PRESETS;
module.exports.PRESET_GROUPS = PRESET_GROUPS;
module.exports.RECENT_MAX = RECENT_MAX;
/* 新建笔记相关的纯函数（测试直接验路径与模板文本） */
module.exports.META_FIELDS = META_FIELDS;
module.exports.stamp17 = stamp17;
module.exports.sanitizeNoteName = sanitizeNoteName;
module.exports.newNotePath = newNotePath;
module.exports.newNoteContent = newNoteContent;
module.exports.NOTE_TEMPLATE_KEYS = NOTE_TEMPLATE_KEYS;
/* 格式校验（原 metadata-ai 的格式巡检） */
module.exports.FORMAT_KEYS = FORMAT_KEYS;
module.exports.FORMAT_RULES = FORMAT_RULES;
module.exports.formatIssues = formatIssues;
module.exports.unknownKeys = unknownKeys;
module.exports.KNOWN_EXTRA_KEYS = KNOWN_EXTRA_KEYS;
module.exports.editDistance = editDistance;
module.exports.hasFormatProblem = hasFormatProblem;
/* 名字格式校验（md 文件名 + 目录名） */
module.exports.nameIssues = nameIssues;
module.exports.pathNameIssues = pathNameIssues;
module.exports.NAME_MAX_LEN = NAME_MAX_LEN;
module.exports.DeleteConfirmModal = DeleteConfirmModal;
module.exports.FormatReportModal = FormatReportModal;
/* AI 建议目录（纯离线：拼文本 + 解析路径） */
module.exports.dirTreeInfo = dirTreeInfo;
module.exports.buildDirPrompt = buildDirPrompt;
module.exports.parseSuggestedDir = parseSuggestedDir;
module.exports.resolveDirAgainst = resolveDirAgainst;
module.exports.buildImportedNote = buildImportedNote;
module.exports.cleanDirSeg = cleanDirSeg;
module.exports.AiSuggestModal = AiSuggestModal;
/* Token 统计（原 char-count-updater） */
module.exports.splitFrontmatter = splitFrontmatter;
module.exports.analyzeBody = analyzeBody;
module.exports.estimateTokens = estimateTokens;
module.exports.tokenCountOfContent = tokenCountOfContent;
/* 白名单（自治范围）纯函数 */
module.exports.normalizeWhitelist = normalizeWhitelist;
module.exports.pathInWhitelist = pathInWhitelist;
module.exports.DEFAULT_WHITELIST = DEFAULT_WHITELIST;
module.exports.DEFAULT_SETTINGS = DEFAULT_SETTINGS;
