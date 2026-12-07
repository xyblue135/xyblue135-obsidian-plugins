/*
 * xyblue135 · 快速查找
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

const DEFAULT_SETTINGS = {
    rootFolder: "my_blog/00_docs",
    maxResults: 60,
    pinyinEnabled: true,
    markUndone: true,
    autoOpenPanel: true,        // 启动时在左侧栏打开干净目录树
    ribbonIcon: false,          // 不往最左边那根竖条加图标
    defaultExpandDepth: 1,      // 首次展开到第几层
    showStatusDot: true,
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
                console.warn("[quick-find] lib/pinyin.js 加载失败，拼音搜索已降级");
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

const STATUS_KEYS = ["done", "undone", "open", "unopen"];
const STATUS_LABEL = { done: "完成", undone: "未完成", open: "公开", unopen: "私密" };

class QuickFindIndex {
    constructor(plugin) {
        this.plugin = plugin;
        this.items = [];
        this.byPath = new Map();
        this.built = false;
        this.needsRebuild = true;
    }

    get app() { return this.plugin.app; }
    get root() { return (this.plugin.settings.rootFolder || "").replace(/^\/+|\/+$/g, ""); }

    markDirty() {
        this.needsRebuild = true;
        this.treeData = null;
    }

    build() {
        const app = this.app;
        const root = this.root;
        const files = app.vault.getMarkdownFiles();
        const items = [];
        const prefix = root ? root + "/" : "";
        for (const file of files) {
            if (prefix && file.path.indexOf(prefix) !== 0) continue;
            const rel = prefix ? file.path.slice(prefix.length) : file.path;
            const fm = (app.metadataCache.getFileCache(file) || {}).frontmatter || {};
            const name = file.basename;
            const { py, index } = buildPy(name);
            const title = fm.AI_title || "";
            const tags = Array.isArray(fm.AI_tags) ? fm.AI_tags.map(String) : (fm.tags ? String(fm.tags).split(/[,\s]+/).filter(Boolean) : []);
            const status = String(fm.status || "").replace(/^[🟢🔴🟡⚪]\s*/u, "").trim().toLowerCase();
            const item = {
                file,
                name,
                nameLower: name.toLowerCase(),
                path: file.path,
                rel,
                dirRel: rel.indexOf("/") >= 0 ? rel.slice(0, rel.lastIndexOf("/")) : "",
                title,
                titleLower: String(title).toLowerCase(),
                tags,
                tagsLower: tags.map((t) => String(t).toLowerCase()),
                status: STATUS_KEYS.indexOf(status) >= 0 ? status : "",
                summary: fm.AI_summary_short || "",
                mtime: (file.stat && file.stat.mtime) || 0,
                py,
                pyIndex: index,
            };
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

    /* 解析查询串 -> { text: [...], dirs: [...], tags: [...], states: [...] } */
    parseQuery(q) {
        const out = { text: [], dirs: [], tags: [], states: [] };
        const parts = String(q || "").trim().split(/\s+/).filter(Boolean);
        for (const p of parts) {
            if (p.startsWith("/") && p.length > 1) out.dirs.push(p.slice(1).toLowerCase());
            else if (p.startsWith("#") && p.length > 1) out.tags.push(p.slice(1).toLowerCase());
            else if (p.startsWith("@") && p.length > 1) {
                const v = p.slice(1).toLowerCase();
                if (STATUS_KEYS.indexOf(v) >= 0) out.states.push(v);
                else if (v === "todo" || v === "un") out.states.push("undone");
                else if (v === "ok") out.states.push("done");
            } else out.text.push(p.toLowerCase());
        }
        return out;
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

    search(query) {
        this.ensure();
        const parsed = this.parseQuery(query);
        const hasText = parsed.text.length > 0;
        if (!hasText && !parsed.dirs.length && !parsed.tags.length && !parsed.states.length) return [];

        const results = [];
        for (const item of this.items) {
            if (parsed.states.length && parsed.states.indexOf(item.status) < 0) continue;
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
            if (Date.now() - item.mtime < 30 * 86400000) total += 5;
            results.push({ item, score: total, charPos });
        }
        results.sort((a, b) => (b.score - a.score) || (b.item.mtime - a.item.mtime));
        return results.slice(0, this.plugin.settings.maxResults);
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

const VIEW_TYPE = "xyblue135-quick-find-view";

class FinderPanel {
    constructor(host) {
        this.app = host.app;
        this.plugin = host.plugin;
        this.containerEl = host.containerEl;
        this.compact = !!host.compact;
        this.mode = "tree";
        this.active = 0;
        this.rows = [];
        this.expanded = null;
        this.destroyed = false;
        this._saveTimer = 0;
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
                placeholder: this.compact ? "拼音 / 标题 / @undone" : "标题 / 拼音首字母(fxdl) / @undone / /分类 / #标签",
                spellcheck: "false",
                autocomplete: "off",
            },
        });
        this.input.addEventListener("input", () => this.onInput());
        this.input.addEventListener("keydown", (e) => this.onKey(e));

        const tools = head.createDiv({ cls: "qf-tools" });
        this.iconBtn(tools, "chevrons-down", "全部展开", () => this.expandAll(true));
        this.iconBtn(tools, "chevrons-up", "全部折叠", () => this.expandAll(false));

        this.body = root.createDiv({ cls: "qf-body" });

        this.render();

        // 拼音表异步就绪后重绘一次（首帧可能还没加载完，搜索高亮会缺）
        Promise.resolve(ensurePinyin(this.app, this.plugin.manifest.dir)).then(() => {
            if (!this.destroyed && this.mode === "search") this.render();
        });
    }

    destroy() {
        this.destroyed = true;
        this.rows = [];
        this.expanded = null;
        if (this._saveTimer) window.clearTimeout(this._saveTimer);
    }

    focus() {
        if (this.input) this.input.focus();
    }

    iconBtn(parent, icon, title, handler) {
        const btn = parent.createEl("button", { cls: "qf-icon-btn" });
        btn.title = title;
        try { btn.setAttribute("aria-label", title); } catch (e) { }
        try { obsidian_1.setIcon(btn, icon); } catch (e) { btn.setText("·"); }
        btn.addEventListener("click", (e) => { e.preventDefault(); handler(); });
        return btn;
    }

    /* ---------- 渲染分派 ---------- */

    render() {
        if (!this.input || this.destroyed) return;
        const q = String(this.input.value || "").trim();
        if (q) this.renderSearch(this.input.value);
        else this.renderTree();
    }

    /* 文件增删改后刷新：保留当前选中的节点 */
    refresh() {
        const prev = this.rows[this.active] ? this.rows[this.active].node : null;
        this.render();
        if (prev) this.revealNode(prev);
    }

    onInput() {
        const q = String(this.input.value || "").trim();
        if (q) this.renderSearch(this.input.value);
        else this.renderTree();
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
        const keep = this.rows[this.active] ? this.rows[this.active].node : null;
        this.renderTree();
        if (keep) this.revealNode(keep);
    }

    renderTree() {
        if (!this.body || this.destroyed) return;
        this.mode = "tree";
        const tree = this.index.tree();
        this.initExpanded(tree);
        this.body.empty();
        this.rows = [];
        this.renderChildren(tree, 0);
        if (!this.rows.length) {
            this.body.createDiv({
                cls: "qf-empty",
                text: "搜索范围里没有笔记。检查设置里的「搜索范围」：" + (this.settings.rootFolder || "(库根)"),
            });
            return;
        }
        if (this.active >= this.rows.length) this.active = this.rows.length - 1;
        if (this.active < 0) this.active = 0;
        this.paint();
    }

    renderChildren(node, depth) {
        for (const child of node.children) {
            if (child.type === "folder") {
                this.rows.push({ kind: "folder", node: child, el: this.folderRow(child, depth) });
                if (this.isExpanded(child.relPath)) this.renderChildren(child, depth + 1);
            } else {
                this.rows.push({ kind: "note", node: child, el: this.noteRow(child, depth) });
            }
        }
    }

    folderRow(node, depth) {
        const row = this.body.createDiv({ cls: "qf-row qf-folder" });
        row.style.paddingLeft = (6 + Math.max(0, depth - 1) * 13) + "px";
        const tw = row.createSpan({ cls: "qf-twist" });
        try { obsidian_1.setIcon(tw, this.isExpanded(node.relPath) ? "chevron-down" : "chevron-right"); } catch (e) { }
        row.createSpan({ cls: "qf-wname", text: node.name });
        row.createSpan({ cls: "qf-wcount", text: String(node.total) });
        row.title = node.relPath + " · " + node.total + " 篇";
        row.addEventListener("click", () => this.toggleFolder(node));
        return row;
    }

    noteRow(node, depth) {
        const item = node.item;
        const row = this.body.createDiv({ cls: "qf-row qf-note" });
        row.style.paddingLeft = (6 + Math.max(0, depth - 1) * 13 + 15) + "px";
        if (this.settings.showStatusDot !== false) {
            const dot = row.createSpan({ cls: "qf-dot" });
            if (item.status) {
                dot.dataset.status = item.status;
                dot.title = STATUS_LABEL[item.status] || item.status;
            } else {
                dot.addClass("is-none");
            }
        }
        if (item.status === "undone") row.addClass("is-undone");
        const name = row.createSpan({ cls: "qf-wname" });
        name.innerHTML = highlightName(item.name, null);
        row.title = (item.rel ? item.rel + "\n" : "") + (item.title || item.name);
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

    toggleFolder(node) {
        this.setExpanded(node.relPath, !this.isExpanded(node.relPath));
        this.renderTree();
        this.revealNode(node);
    }

    /* ---------- 搜索结果 ---------- */

    renderSearch(q) {
        if (!this.body || this.destroyed) return;
        this.mode = "search";
        const results = this.index.search(q);
        this.body.empty();
        this.rows = [];
        this.active = 0;
        if (!results.length) {
            this.body.createDiv({ cls: "qf-empty", text: "没有匹配。试试拼音首字母（fxdl）、/分类 或 #标签" });
            return;
        }
        for (const r of results) {
            this.rows.push({ kind: "note", node: { item: r.item }, el: this.resultRow(r), result: r });
        }
        this.paint();
    }

    resultRow(r) {
        const it = r.item;
        const row = this.body.createDiv({ cls: "qf-row qf-result" });
        if (this.settings.showStatusDot !== false) {
            const dot = row.createSpan({ cls: "qf-dot" });
            if (it.status) {
                dot.dataset.status = it.status;
                dot.title = STATUS_LABEL[it.status] || it.status;
            } else {
                dot.addClass("is-none");
            }
        }
        const main = row.createDiv({ cls: "qf-main" });
        const nameEl = main.createDiv({ cls: "qf-name" });
        nameEl.innerHTML = highlightName(it.name, r.charPos);

        const meta = main.createDiv({ cls: "qf-meta" });
        if (r.reason) meta.createSpan({ cls: "qf-badge", text: r.reason });
        if (it.dirRel) meta.createSpan({ cls: "qf-dir", text: it.dirRel });
        if (!this.compact && it.title && it.titleLower !== it.nameLower) {
            meta.createSpan({ cls: "qf-title", text: "· " + it.title });
        }
        if (!this.compact && it.tags.length) {
            for (const t of it.tags.slice(0, 3)) meta.createSpan({ cls: "qf-tag", text: "#" + t });
        }

        row.addEventListener("click", (e) => {
            this.focus();
            this.openItem(it, e);
        });
        row.addEventListener("contextmenu", (e) => this.noteMenu(e, it));
        return row;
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
        menu.addItem((i) => i.setTitle("在默认文件树中显示").setIcon("folder-tree").onClick(() => {
            try { this.app.showInFolder(item.path); } catch (err) { }
        }));
        menu.addItem((i) => i.setTitle("复制路径").setIcon("copy").onClick(() => {
            try { navigator.clipboard.writeText(item.path); } catch (err) { }
        }));
        menu.showAtMouseEvent(e);
    }
}

/* ---------------- 左侧栏视图 ---------------- */

class QuickFindView extends obsidian_1.ItemView {
    constructor(leaf, plugin) {
        super(leaf);
        this.plugin = plugin;
        this.panel = null;
    }

    getViewType() { return VIEW_TYPE; }
    getDisplayText() { return "快速查找"; }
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

class QuickFindModal extends obsidian_1.Modal {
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

class QuickFindSettingTab extends obsidian_1.PluginSettingTab {
    constructor(app, plugin) {
        super(app, plugin);
        this.plugin = plugin;
    }

    display() {
        const { containerEl } = this;
        containerEl.empty();
        containerEl.createEl("h3", { text: "快速查找" });

        new obsidian_1.Setting(containerEl)
            .setName("搜索范围")
            .setDesc("只索引这个目录下的笔记（相对库根）。留空表示整个库。")
            .addText((t) => t
                .setPlaceholder("my_blog/00_docs")
                .setValue(this.plugin.settings.rootFolder)
                .onChange(async (v) => {
                    this.plugin.settings.rootFolder = v.trim().replace(/^\/+|\/+$/g, "");
                    await this.plugin.saveSettings();
                    this.plugin.index.markDirty();
                    this.plugin.index.ensure();
                    this.plugin.refreshViews();
                }));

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
            .setDesc("在笔记名左侧显示 status 字段对应的颜色点（完成 / 未完成 / 公开 / 私密）。")
            .addToggle((t) => t
                .setValue(this.plugin.settings.showStatusDot !== false)
                .onChange(async (v) => {
                    this.plugin.settings.showStatusDot = v;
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
            .setName("最大结果数")
            .setDesc("搜索最多返回多少条。")
            .addSlider((s) => s
                .setLimits(20, 200, 10)
                .setValue(Number(this.plugin.settings.maxResults) || 60)
                .setDynamicTooltip()
                .onChange(async (v) => {
                    this.plugin.settings.maxResults = v;
                    await this.plugin.saveSettings();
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
            "空格分隔 = AND；如 fxdl（拼音首字母）、反向代理（字面）、/网络（目录）、#homelab（标签）、@undone（状态）。"
        );
    }
}

/* ---------------- 插件入口 ---------------- */

class QuickFindPlugin extends obsidian_1.Plugin {
    async onload() {
        await this.loadSettings();
        this.index = new QuickFindIndex(this);
        this._refreshTimer = 0;

        this.registerView(VIEW_TYPE, (leaf) => new QuickFindView(leaf, this));

        // 拼音表预热（不阻塞启动）
        ensurePinyin(this.app, this.manifest.dir);

        this.addCommand({
            id: "open-panel",
            name: "打开快速查找面板（左侧栏）",
            callback: () => this.activateView(true),
        });
        this.addCommand({
            id: "open",
            name: "快速查找（弹窗）",
            callback: () => new QuickFindModal(this.app, this).open(),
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

        // 侧栏图标：默认关（用户明确不要，只留左侧面板 tab）
        if (this.settings.ribbonIcon) {
            const ribbonEl = this.addRibbonIcon("folder-tree", "快速查找面板", () => this.activateView(true));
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

        this.addSettingTab(new QuickFindSettingTab(this.app, this));

        this.app.workspace.onLayoutReady(() => {
            if (!this.settings.autoOpenPanel) return;
            if (this.app.workspace.getLeavesOfType(VIEW_TYPE).length) return;   // 布局里已有，Obsidian 自己恢复
            Promise.resolve(this.activateView(true)).catch((e) => console.warn("[quick-find] 打开面板失败", e));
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

    async loadSettings() {
        this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    }

    async saveSettings() {
        await this.saveData(this.settings);
    }
}

module.exports = QuickFindPlugin;
