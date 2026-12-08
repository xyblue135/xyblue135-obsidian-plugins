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
    /* 第二行补充信息 —— 默认全关：左侧栏不拉宽时一行放不下，开了要给面板留地方 */
    showAiTitle: false,         // AI_title（和笔记名不一样时才显示）
    showAiTags: false,          // AI_tags（最多 3 个）
    showUpdated: false,         // updated 时间戳
    staleDays: 90,              // 筛「未完成」时，超过这么多天没更新算搁置（原待完成工作台的阈值）
    expandedDirs: null,         // null = 未初始化，按 defaultExpandDepth 展开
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
 * 第一项就是「未完成」——每天最常干的事是找还没写完的那几篇。 */
const PRESETS = [
    { label: "未完成", token: "@undone", hint: "status: undone" },
    { label: "私密", token: "@unopen", hint: "visibility: unopen（树里整行 30% 透明度）" },
    { label: "缺元", token: "@缺元", hint: "AI_title / AI_tags / AI_technical_depth / AI_summary_short 缺任一项" },
    { label: "需复核", token: "@过时", hint: "AI_freshness: 部分可用 + 不可用" },
    { label: "空壳", token: "@空", hint: "token_count < 100" },
    { label: "长篇", token: "@长2000", hint: "token_count >= 2000" },
];

/* 同类条件互斥：已经写了 @done 再点「未完成」，要先把 @done 摘掉，
 * 否则两个 AND 起来恒为空集，看起来像「点了没反应」。 */
const SLOT_PATTERNS = {
    status: /^@(done|undone|todo|pending|ok|finish|un)$/i,
    vis: /^@(open|unopen|private|priv|public|pub)$/i,
    fresh: /^@(可用|部分可用|不可用|过时|旧|新)$/i,
    size: /^@(空|短|长|长\d+)$/i,
};
function slotOfToken(token) {
    for (const k of Object.keys(SLOT_PATTERNS)) if (SLOT_PATTERNS[k].test(token)) return k;
    return null;
}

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

/* 只写 5 个工作流键：AI_* 十键交给 metadata-ai 生成，不在这里编假值。
 * 换行用 CRLF —— 库里正文都是 CRLF，混进 LF 会让 diff 整篇变动。 */
function newNoteContent(name, now) {
    const s = stamp17(now);
    return [
        "---",
        "status: undone",
        "visibility: unopen",
        "created: " + s,
        "updated: " + s,
        "token_count: 0",
        "---",
        "",
        "# " + sanitizeNoteName(name),
        "",
    ].join("\r\n");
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
            const item = {
                file,
                name,
                nameLower: name.toLowerCase(),
                path: file.path,
                rel,
                dirRel: rel.indexOf("/") >= 0 ? rel.slice(0, rel.lastIndexOf("/")) : "",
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

    /* 查询串 -> { text, dirs, tags, states, vis, flags, sort }
     *
     *   /分类   #标签
     *   @done @undone             进度
     *   @open @unopen             公开性（@private / @pub 同义）
     *   @过时 @旧 @新              时效（AI_freshness 三档）
     *   @深 @深50                  技术深度 >= 50（裸 @深 默认 40，p75 是 43）
     *   @长 @长2000                篇幅（token_count，裸 @长 默认 1500，p75 是 1799）
     *   @空 @短                    空壳（<100 字，全库 10 篇）/ 短文（<800 字）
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
                if (v === "空" || v === "empty" || v === "stub") { out.flags.push({ type: "size", max: 100 }); continue; }
                if (v === "短" || v === "short") { out.flags.push({ type: "size", max: 800 }); continue; }
                if ((m = /^(?:深|deep)(\d+)$/.exec(v))) { out.flags.push({ type: "depth", min: +m[1] }); continue; }
                if (v === "深" || v === "deep") { out.flags.push({ type: "depth", min: 40 }); continue; }
                if ((m = /^(?:长|long)(\d+)$/.exec(v))) { out.flags.push({ type: "size", min: +m[1] }); continue; }
                if (v === "长" || v === "long") { out.flags.push({ type: "size", min: 1500 }); continue; }
            }
            out.text.push(p.toLowerCase());
        }
        return out;
    }

    /* 数值 / 时效类过滤（放在循环外，避免每个 item 重复解析 query） */
    matchFlags(item, flags) {
        for (const f of flags) {
            if (f.type === "fresh") {
                if (!item.freshness || f.any.indexOf(item.freshness) < 0) return false;
            } else if (f.type === "missing") {
                if (!item.missing || !item.missing.length) return false;
            } else if (f.type === "complete") {
                if (item.missing && item.missing.length) return false;
            } else if (f.type === "depth") {
                if (item.depth == null || item.depth < f.min) return false;
            } else if (f.type === "size") {
                if (f.min != null && item.tokens < f.min) return false;
                if (f.max != null && item.tokens > f.max) return false;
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

        const results = [];
        for (const item of this.items) {
            if (parsed.states.length && parsed.states.indexOf(item.status) < 0) continue;
            if (parsed.vis.length && parsed.vis.indexOf(item.visibility) < 0) continue;
            if (!this.matchFlags(item, parsed.flags)) continue;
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
        if (sorter) results.sort(sorter);
        else results.sort((a, b) => (b.score - a.score) || (b.item.updated - a.item.updated));
        return results;
    }

    /* ---------------- 目录树（面板用） ----------------
     * 目标：只看见「分类 -> 文章」两层，看不见 fu_jian、看不见附件。
     * 关键一步是压平：库里每篇都是 `文章名/文章名.md` + 同级 fu_jian/，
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

/* ---------------- 面板主体（左侧栏视图 / 弹窗 共用） ----------------
 * 左侧栏版：常驻的干净目录树（无 fu_jian、无附件），顶部一个搜索框。
 * 弹窗版：宽面板，搜索优先（结果带目录/标签等更多信息）。
 * 两者共用 FinderPanel，只是 compact 标志与宿主不同。 */

const VIEW_TYPE = "xyblue135-files-diy-view";

/* 层级缩进：每层 14px，第一层左边留 6px。
 * 缩进不再写进 padding-left，而是由行首一根固定宽度的「竖线栏」(.qf-rails) 撑出来 ——
 * 栏里按 14px 铺一张竖线网格，正好落在每层折叠箭头的中线上。
 * 于是一支展开的分支从上往下能连出一根贯穿的竖线，谁套着谁一眼看得出来。 */
const INDENT_STEP = 14;
const INDENT_BASE = 6;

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
                    : "筛选目录树：标题 / 拼音首字母(fxdl) / @undone / @unopen / @过时 / @深40 / @长 / /分类 / #标签",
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
        this.presetsEl = root.createDiv({ cls: "qf-presets" });
        this.renderPresets();

        /* 新建笔记条：平时收起，点 + 才展开（面板窄，不能常驻一个空输入框） */
        this.newbarEl = root.createDiv({ cls: "qf-newbar is-hidden" });
        this.buildNewBar();

        /* 筛选状态条：正在筛的时候才出现，告诉用户命中多少、可一键清空。
         * 不写这个的话，筛选后目录树少了半边，很容易以为文件被删了。 */
        this.hitbarEl = root.createDiv({ cls: "qf-hitbar is-hidden" });

        this.body = root.createDiv({ cls: "qf-body" });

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
        if (row && row.kind === "note") return row.node.item.dirRel || "";
        /* 什么都没选：落在第一个白名单目录下（绝不要落到库根，自治系统之外） */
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
        /* 这个输入框在面板内部：keydown 不能冒泡给面板的 onKey，否则 ↑↓ 会去移动树 */
        this.newbarInput.addEventListener("keydown", (e) => {
            e.stopPropagation();
            if (e.key === "Enter") { e.preventDefault(); this.commitNewNote(); }
            else if (e.key === "Escape") { e.preventDefault(); this.closeNewBar(); this.focus(); }
        });
        const ok = bar.createEl("button", { cls: "qf-newbar-ok", text: "创建" });
        ok.title = "Enter";
        ok.addEventListener("click", (e) => { if (e && e.preventDefault) e.preventDefault(); this.commitNewNote(); });
        const cancel = bar.createEl("button", { cls: "qf-newbar-cancel", text: "×" });
        cancel.title = "取消（Esc）";
        cancel.addEventListener("click", (e) => { if (e && e.preventDefault) e.preventDefault(); this.closeNewBar(); this.focus(); });
    }

    openNewBar(folder) {
        if (!this.newbarEl) return;
        const f = folder == null ? this.newNoteFolder() : folder;
        /* 记住这次的目标目录：右键 A 目录后，键盘选中可能还停在 B，
         * 提交时若重新按「当前选中」推断，就会建到 B 去。 */
        this.newbarFolder = f;
        /* 显示时剥掉白名单前缀：面板太窄，`00-files-diy-…/0_代码` 会把输入框挤没，
         * 只留「相对白名单根」的那一段（多层用 " / " 连起来）。真实路径仍在 title 里。 */
        const rootName = String(this.index.roots[0] || "库根").split("/").filter(Boolean).pop() || "库根";
        const stripRoot = (p) => {
            const pre = this.index.roots.find((r) => p === r || p.indexOf(r + "/") === 0);
            if (!pre) return p || rootName;
            const rest = p === pre ? "" : p.slice(pre.length + 1);
            return rest ? rest.split("/").join(" / ") : rootName;
        };
        this.newbarEl.removeClass("is-hidden");
        this.newbarDir.setText(stripRoot(f) + " /");
        this.newbarDir.title = "将创建：" + newNotePath(f, "笔记名");
        this.newbarInput.value = "";
        if (this.newbarInput.focus) this.newbarInput.focus();
    }

    closeNewBar() {
        this.newbarFolder = null;
        if (!this.newbarEl) return;
        this.newbarEl.addClass("is-hidden");
        if (this.newbarInput) this.newbarInput.value = "";
    }

    async ensureFolder(path) {
        const vault = this.app.vault;
        const parts = String(path || "").split("/").filter(Boolean);
        let cur = "";
        for (const p of parts) {
            cur = cur ? cur + "/" + p : p;
            if (vault.getAbstractFileByPath(cur)) continue;
            try { await vault.createFolder(cur); } catch (e) { /* 并发下可能已被建好 */ }
        }
    }

    /* 创建：路径 = 分类/笔记名/笔记名.md，内容只写 5 个工作流键（AI_* 交给 metadata-ai）。
     * 重名不覆盖，自动加「 2」「 3」。 */
    async commitNewNote() {
        const name = sanitizeNoteName(this.newbarInput && this.newbarInput.value);
        if (!name) { new obsidian_1.Notice("先写个笔记名"); return; }
        /* 优先用打开新建条时记下的目录（右键点的那个），没有再按当前选中推断 */
        const folder = this.newbarFolder == null ? this.newNoteFolder() : this.newbarFolder;
        const vault = this.app.vault;
        let path = newNotePath(folder, name);
        let i = 2;
        while (vault.getAbstractFileByPath(path)) path = newNotePath(folder, name + " " + i++);
        try {
            const dir = path.slice(0, path.lastIndexOf("/"));
            if (dir) await this.ensureFolder(dir);
            /* 每篇自带附件仓：同名目录下建一个空的 fu_jian/。
             * 配合 Obsidian 原生附件目录 ./fu_jian，粘贴时就地落位，不依赖任何附件插件；
             * 粘贴图片/附件时目录已经是现成的。 */
            await this.ensureFolder(dir ? dir + "/fu_jian" : "fu_jian");
            const file = await vault.create(path, newNoteContent(name, new Date()));
            this.closeNewBar();
            this.index.markDirty();
            this.render();
            new obsidian_1.Notice("已创建 " + path);
            try { if (file) this.app.workspace.getLeaf("tab").openFile(file); } catch (e) { }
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
        for (const p of PRESETS) {
            const btn = box.createEl("button", { cls: "qf-chip", text: p.label });
            btn.dataset.token = p.token;
            btn.title = p.token + "\n" + p.hint + "\n（再点一次取消）";
            btn.addEventListener("click", (e) => {
                if (e && e.preventDefault) e.preventDefault();
                this.applyPreset(p.token);
            });
            this.chips.push({ el: btn, token: p.token });
        }
        this.syncPresets();
    }

    /* 输入框里已经有这个条件 -> 按钮点亮 */
    syncPresets() {
        const toks = String((this.input && this.input.value) || "").trim().split(/\s+/).filter(Boolean);
        for (const c of this.chips || []) c.el.toggleClass("is-on", toks.indexOf(c.token) >= 0);
    }

    /* 点按钮 = 改输入框里的条件，和手打完全等价（不另开一套过滤逻辑） */
    applyPreset(token) {
        if (!this.input) return;
        const cur = String(this.input.value || "").trim();
        let toks = cur ? cur.split(/\s+/).filter(Boolean) : [];
        const at = toks.indexOf(token);
        if (at >= 0) {
            toks.splice(at, 1);                       // 再点一次 = 取消
        } else {
            const slot = slotOfToken(token);
            if (slot) toks = toks.filter((t) => !SLOT_PATTERNS[slot].test(t));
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

    /* 文件增删改后刷新：保留当前选中的节点 */
    refresh() {
        const prev = this.rows[this.active] ? this.rows[this.active].node : null;
        this.render();
        if (prev) this.revealNode(prev);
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
        if (this.filter) {
            /* 筛选态：只处理「命中的目录」，别把整棵树的展开状态一起改了。
             * 筛选默认全折叠，所以这里只有「全部展开」有意义。 */
            this.filter.open = open ? new Set(this.filter.counts.keys()) : new Set();
            this.renderTree();
            if (keep) this.revealNode(keep);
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
        this.renderTree();
        if (keep) this.revealNode(keep);
    }

    renderTree() {
        if (!this.body || this.destroyed) return;
        const q = String((this.input && this.input.value) || "").trim();
        this.mode = q ? "filter" : "tree";
        const tree = this.index.tree();
        this.initExpanded(tree);

        /* 展开集合由 buildFilter 自己按「条件是否变了」决定，这里不再额外记账 */
        this.filter = q ? this.buildFilter(q) : null;

        this.body.empty();
        this.rows = [];
        this.tailRows = [];
        this.renderHitbar();

        if (this.filter && !this.filter.total) {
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
        if (this.active >= this.rows.length) this.active = this.rows.length - 1;
        if (this.active < 0) this.active = 0;
        this.paint();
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
        /* 默认全折叠：筛选只负责回答「哪些目录里有货」，展开哪一支由用户自己点。
         * 同一个条件下重绘（点目录、改开关）沿用上次的展开集合，否则点一下就被重置。 */
        let open;
        if (this.filter && this.filter.q === q) {
            open = new Set(this.filter.open);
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
        return { q, total: items.length, matched, counts, open, stats, sorter: SORTERS[parsed.sort] || null };
    }

    /* 筛选态下目录是否展开：只有一个来源 —— 这次筛选里用户点开过哪些目录 */
    isOpen(node) {
        if (!this.filter) return this.isExpanded(node.relPath);
        return this.filter.open.has(node.relPath);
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
            text: "筛选中 · 命中 " + f.total + " / " + this.index.items.length + " 篇",
        });
        txt.title = "默认只列有货的目录，点目录行展开查看里面的笔记；顶部的展开按钮可一次全摊开";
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
            kids = kids.filter((c) => (c.type === "folder" ? f.counts.has(c.relPath) : f.matched.has(c.item.path)));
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
        if (f) {
            /* 命中数 / 总数：一眼看出这个目录是被整段留下还是只留了几篇 */
            const hit = f.counts.get(node.relPath) || 0;
            row.createSpan({ cls: "qf-wcount is-hit", text: hit + "/" + node.total });
        } else {
            row.createSpan({ cls: "qf-wcount", text: String(node.total) });
        }
        row.title = node.relPath + (f ? " · 命中 " + (f.counts.get(node.relPath) || 0) + " / 共 " + node.total + " 篇" : " · " + node.total + " 篇");
        /* 目录行右侧的「+」：悬停才显形，点它在这个目录下新建（不用先把目录展开再找位置） */
        const add = row.createSpan({ cls: "qf-folder-add" });
        try { obsidian_1.setIcon(add, "plus"); } catch (e) { add.setText("+"); }
        add.title = "在「" + (node.relPath || "根") + "」下新建笔记";
        add.addEventListener("click", (e) => {
            if (e) { e.stopPropagation(); if (e.preventDefault) e.preventDefault(); }
            this.openNewBar(node.relPath);
        });
        row.addEventListener("click", () => this.toggleFolder(node));
        /* 右键功能卡：新建笔记的主入口。文件夹和笔记都能右键，位置就是点的那个节点。 */
        row.addEventListener("contextmenu", (e) => this.folderMenu(e, node));
        return row;
    }

    /* 目录行右键：只放跟「这个目录」有关的动作 */
    folderMenu(e, node) {
        e.preventDefault();
        const rel = node.relPath || "";
        const menu = new obsidian_1.Menu();
        menu.addItem((i) => i.setTitle("新建笔记").setIcon("file-plus")
            .onClick(() => this.openNewBar(rel)));
        menu.addItem((i) => i.setTitle("展开 / 折叠").setIcon("chevrons-up-down")
            .onClick(() => this.toggleFolder(node)));
        menu.addItem((i) => i.setTitle("复制路径").setIcon("copy")
            .onClick(() => { try { navigator.clipboard.writeText(rel); } catch (err) { } }));
        menu.showAtMouseEvent(e);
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
            const t = String(item.title || "").trim();
            if (t && t !== item.name) out.push({ cls: "qf-d-title", text: t });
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
        /* 只开了「更新时间」时，一个日期不值得单独占一行，直接挂在第一行末尾 */
        if (parts.length === 1 && parts[0].cls === "qf-d-time") {
            const el = parent.createSpan({ cls: "qf-inline-time", text: parts[0].text });
            el.title = "updated: " + parts[0].text;
            return el;
        }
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
        if (item.freshNote) lines.push(item.freshNote);
        return lines.join("\n");
    }

    toggleFolder(node) {
        if (this.filter) {
            /* 筛选态：折叠状态只活在这次筛选里，不写进 expandedDirs，
             * 免得筛一次就改掉用户平时的树形展开习惯。 */
            if (this.isOpen(node)) this.filter.open.delete(node.relPath);
            else this.filter.open.add(node.relPath);
            this.renderTree();
            this.revealNode(node);
            return;
        }
        this.setExpanded(node.relPath, !this.isExpanded(node.relPath));
        this.renderTree();
        this.revealNode(node);
    }

    /* ---------- 交互 ---------- */

    paint() {
        for (let i = 0; i < this.rows.length; i++) {
            this.rows[i].el.toggleClass("is-active", i === this.active);
        }
        const el = this.rows[this.active] && this.rows[this.active].el;
        if (el && el.scrollIntoView) el.scrollIntoView({ block: "nearest" });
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
        this.app.workspace.openLinkText(item.path, "", mode);
    }

    noteMenu(e, item) {
        e.preventDefault();
        const menu = new obsidian_1.Menu();
        menu.addItem((i) => i.setTitle("在新标签页打开").setIcon("file-plus").onClick(() => this.openItem(item, { ctrlKey: true })));
        /* 缺元数据时才出现：这就是原「待完成工作台」最有用的一条引导 ——
         * 不用切面板，右键就能把这篇交给 metadata-ai 补全。 */
        if (item.missing && item.missing.length) {
            menu.addItem((i) => i.setTitle("生成 AI 元数据（缺 " + item.missing.length + " 项）")
                .setIcon("sparkles")
                .onClick(() => this.generateMeta(item)));
        }
        menu.addItem((i) => i.setTitle("在此目录下新建笔记").setIcon("plus").onClick(() => this.openNewBar(item.dirRel || "")));
        menu.addItem((i) => i.setTitle("在默认文件树中显示").setIcon("folder-tree").onClick(() => {
            try { this.app.showInFolder(item.path); } catch (err) { }
        }));
        menu.addItem((i) => i.setTitle("复制路径").setIcon("copy").onClick(() => {
            try { navigator.clipboard.writeText(item.path); } catch (err) { }
        }));
        menu.showAtMouseEvent(e);
    }

    /* 打开笔记再触发 metadata-ai 的生成命令。延时是因为切文件后编辑器要一帧才就绪，
     * 立刻执行命令会作用在上一个活动文件上。 */
    generateMeta(item) {
        const cmd = "00_xyblue135-metadata-ai:generate-summary-and-tags";
        try { this.app.workspace.openLinkText(item.path, "", false); } catch (e) { }
        window.setTimeout(() => {
            try { this.app.commands.executeCommandById(cmd); }
            catch (e) { new obsidian_1.Notice("未找到 AI 元数据插件（可能未启用）"); }
        }, 500);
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
            "勾选后笔记行变成两行：第一行名字 + 时效，第二行放这些内容，不点进去也能知道这篇在讲什么。" +
            "第二行会占宽度，建议把左侧面板拉宽一些（拖分隔条）。三个都关时回到默认的单行：状态灯 + 私密透明度 + 时效三档。"
        );

        new obsidian_1.Setting(containerEl)
            .setName("显示 AI_title")
            .setDesc("frontmatter 里的 AI_title（与笔记名重复时不显示，省一行字）。")
            .addToggle((t) => t
                .setValue(!!this.plugin.settings.showAiTitle)
                .onChange(async (v) => {
                    this.plugin.settings.showAiTitle = v;
                    await this.plugin.saveSettings();
                    this.plugin.refreshViews();
                }));

        new obsidian_1.Setting(containerEl)
            .setName("显示 AI_tags")
            .setDesc("frontmatter 里的 AI_tags，最多显示 3 个（写成 #标签）。")
            .addToggle((t) => t
                .setValue(!!this.plugin.settings.showAiTags)
                .onChange(async (v) => {
                    this.plugin.settings.showAiTags = v;
                    await this.plugin.saveSettings();
                    this.plugin.refreshViews();
                }));

        new obsidian_1.Setting(containerEl)
            .setName("显示更新时间")
            .setDesc("frontmatter 里的 updated（17 位时间戳，显示成 2026-12-08；没有就用文件修改时间）。")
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

        this.addSettingTab(new FilesDiySettingTab(this.app, this));

        this.app.workspace.onLayoutReady(() => {
            if (!this.settings.autoOpenPanel) return;
            if (this.app.workspace.getLeavesOfType(VIEW_TYPE).length) return;   // 布局里已有，Obsidian 自己恢复
            Promise.resolve(this.activateView(true)).catch((e) => console.warn("[files-diy] 打开面板失败", e));
        });
    }

    onunload() {
        if (this._refreshTimer) window.clearTimeout(this._refreshTimer);
        this.app.workspace.detachLeavesOfType(VIEW_TYPE);
        this.index = null;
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

    async loadSettings() {
        const loaded = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
        /* 旧版只有一个「搜索范围」rootFolder，现在换成白名单数组。
         * 迁移一次：老值非空就当成唯一白名单项；老值是死的 my_blog/00_docs 就丢掉用默认。 */
        if (!Array.isArray(loaded.whitelist) || !loaded.whitelist.length) {
            const legacy = String(loaded.rootFolder || "").trim().replace(/^\/+|\/+$/g, "");
            loaded.whitelist = legacy && legacy !== "my_blog/00_docs" ? [legacy] : DEFAULT_WHITELIST.slice();
        }
        delete loaded.rootFolder;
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
module.exports.normalizeFreshness = normalizeFreshness;
module.exports.FRESH_LABEL = FRESH_LABEL;
module.exports.PRESETS = PRESETS;
module.exports.slotOfToken = slotOfToken;
/* 新建笔记相关的纯函数（测试直接验路径与模板文本） */
module.exports.META_FIELDS = META_FIELDS;
module.exports.stamp17 = stamp17;
module.exports.sanitizeNoteName = sanitizeNoteName;
module.exports.newNotePath = newNotePath;
module.exports.newNoteContent = newNoteContent;
/* 白名单（自治范围）纯函数 */
module.exports.normalizeWhitelist = normalizeWhitelist;
module.exports.pathInWhitelist = pathInWhitelist;
module.exports.DEFAULT_WHITELIST = DEFAULT_WHITELIST;
module.exports.DEFAULT_SETTINGS = DEFAULT_SETTINGS;
