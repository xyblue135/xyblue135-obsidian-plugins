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
    showRecent: true,
    recentCount: 8,
    markUndone: true,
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

    markDirty() { this.needsRebuild = true; }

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

    /* 空查询时展示：最近打开 + 未完成 */
    recent() {
        this.ensure();
        if (!this.plugin.settings.showRecent) return [];
        const out = [];
        const seen = new Set();
        const last = (this.app.workspace.getLastOpenFiles ? this.app.workspace.getLastOpenFiles() : []) || [];
        for (const p of last) {
            const it = this.byPath.get(p);
            if (it && !seen.has(it.path)) {
                seen.add(it.path);
                out.push({ item: it, score: 0, charPos: [], reason: "最近" });
                if (out.length >= this.plugin.settings.recentCount) break;
            }
        }
        if (this.plugin.settings.markUndone) {
            const undone = this.items.filter((i) => i.status === "undone").sort((a, b) => b.mtime - a.mtime).slice(0, 6);
            for (const it of undone) {
                if (seen.has(it.path)) continue;
                seen.add(it.path);
                out.push({ item: it, score: 0, charPos: [], reason: "未完成" });
            }
        }
        return out;
    }
}

/* ---------------- 面板 ---------------- */

class QuickFindModal extends obsidian_1.Modal {
    constructor(app, plugin) {
        super(app);
        this.plugin = plugin;
        this.results = [];
        this.active = 0;
    }

    onOpen() {
        const { contentEl, modalEl } = this;
        modalEl.addClass("qf-modal");
        contentEl.empty();
        contentEl.addClass("qf-container");

        const head = contentEl.createDiv({ cls: "qf-head" });
        this.input = head.createEl("input", {
            type: "text",
            cls: "qf-input",
            attr: {
                placeholder: "标题 / 拼音首字母(fzdl) / @undone / /分类 / #标签",
                spellcheck: "false",
                autocomplete: "off",
            },
        });
        this.countEl = head.createDiv({ cls: "qf-count" });

        this.listEl = contentEl.createDiv({ cls: "qf-list" });
        this.footEl = contentEl.createDiv({ cls: "qf-foot" });
        this.footEl.innerHTML =
            "<span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>" +
            "<span><kbd>Enter</kbd> 打开</span>" +
            "<span><kbd>Ctrl</kbd>+<kbd>Enter</kbd> 新标签</span>" +
            "<span><kbd>Shift</kbd>+<kbd>Enter</kbd> 分屏</span>" +
            "<span><kbd>Alt</kbd>+<kbd>C</kbd> 复制路径</span>" +
            "<span><kbd>Esc</kbd> 关闭</span>";

        this.input.addEventListener("input", () => this.render());
        this.input.addEventListener("keydown", (e) => this.onKey(e));
        this.render();

        window.setTimeout(() => this.input.focus(), 0);

        // 首次打开时拼音表可能还没就绪，就绪后重绘一次
        Promise.resolve(ensurePinyin(this.app, this.plugin.manifest.dir)).then(() => {
            if (this.input) this.render();
        });
    }

    onClose() {
        this.contentEl.empty();
    }

    onKey(e) {
        const n = this.results.length;
        if (e.key === "ArrowDown") {
            e.preventDefault();
            if (n) { this.active = (this.active + 1) % n; this.paintActive(); }
        } else if (e.key === "ArrowUp") {
            e.preventDefault();
            if (n) { this.active = (this.active - 1 + n) % n; this.paintActive(); }
        } else if (e.key === "Enter") {
            e.preventDefault();
            const r = this.results[this.active];
            if (!r) return;
            let mode = false;
            if (e.ctrlKey || e.metaKey) mode = "tab";
            else if (e.shiftKey) mode = "split";
            this.openItem(r.item, mode);
        } else if (e.key === "c" && e.altKey) {
            e.preventDefault();
            const r = this.results[this.active];
            if (!r) return;
            navigator.clipboard.writeText(r.item.path).then(() => {
                this.countEl.setText("已复制路径");
            });
        }
    }

    openItem(item, mode) {
        this.close();
        this.app.workspace.openLinkText(item.path, "", mode);
    }

    render() {
        const q = this.input.value;
        const empty = !String(q).trim();
        this.results = empty ? this.plugin.index.recent() : this.plugin.index.search(q);
        this.active = 0;
        this.listEl.empty();

        if (!this.results.length) {
            this.countEl.setText(empty ? "" : "0 条");
            const box = this.listEl.createDiv({ cls: "qf-empty" });
            box.setText(empty
                ? "库内没有可索引的笔记，检查设置里的搜索范围"
                : "没有匹配。试试拼音首字母（fzdl）、/分类 或 #标签");
            return;
        }

        this.countEl.setText(this.results.length >= this.plugin.settings.maxResults
            ? this.plugin.settings.maxResults + "+ 条"
            : this.results.length + " 条");

        this.itemEls = [];
        this.results.forEach((r, i) => {
            const it = r.item;
            const row = this.listEl.createDiv({ cls: "qf-row" });
            row.dataset.index = String(i);

            const dot = row.createSpan({ cls: "qf-dot" });
            if (it.status) {
                dot.dataset.status = it.status;
                dot.title = STATUS_LABEL[it.status] || it.status;
            } else {
                dot.addClass("is-none");
            }

            const main = row.createDiv({ cls: "qf-main" });
            const nameEl = main.createDiv({ cls: "qf-name" });
            nameEl.innerHTML = highlightName(it.name, r.charPos);

            const meta = main.createDiv({ cls: "qf-meta" });
            if (r.reason) meta.createSpan({ cls: "qf-badge", text: r.reason });
            if (it.dirRel) meta.createSpan({ cls: "qf-dir", text: it.dirRel });
            if (it.title && it.titleLower !== it.nameLower) {
                meta.createSpan({ cls: "qf-title", text: "· " + it.title });
            }
            if (it.tags.length) {
                for (const t of it.tags.slice(0, 3)) meta.createSpan({ cls: "qf-tag", text: "#" + t });
            }

            row.addEventListener("click", () => this.openItem(it, false));
            row.addEventListener("mousemove", () => {
                if (this.active !== i) { this.active = i; this.paintActive(); }
            });
            this.itemEls.push(row);
        });

        this.paintActive();
    }

    paintActive() {
        if (!this.itemEls) return;
        this.itemEls.forEach((el, i) => el.toggleClass("is-active", i === this.active));
        const el = this.itemEls[this.active];
        if (el && el.scrollIntoView) el.scrollIntoView({ block: "nearest" });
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
            .setDesc("只索引该目录下的笔记（相对库根，留空表示全库）")
            .addText((t) => t
                .setPlaceholder("my_blog/00_docs")
                .setValue(this.plugin.settings.rootFolder)
                .onChange(async (v) => {
                    this.plugin.settings.rootFolder = v.trim();
                    this.plugin.index.markDirty();
                    await this.plugin.saveSettings();
                }));

        new obsidian_1.Setting(containerEl)
            .setName("结果上限")
            .setDesc("列表最多显示多少条")
            .addSlider((s) => s
                .setLimits(20, 200, 10)
                .setValue(this.plugin.settings.maxResults)
                .setDynamicTooltip()
                .onChange(async (v) => {
                    this.plugin.settings.maxResults = v;
                    await this.plugin.saveSettings();
                }));

        new obsidian_1.Setting(containerEl)
            .setName("拼音首字母搜索")
            .setDesc("开启后可用 fzdl 这类首字母查找中文标题（需要 lib/pinyin.js）")
            .addToggle((t) => t
                .setValue(this.plugin.settings.pinyinEnabled)
                .onChange(async (v) => {
                    this.plugin.settings.pinyinEnabled = v;
                    this.plugin.index.markDirty();
                    await this.plugin.saveSettings();
                }));

        new obsidian_1.Setting(containerEl)
            .setName("空输入时显示最近与未完成")
            .setDesc("打开面板还没输入时，先列出最近打开的笔记和未完成的笔记")
            .addToggle((t) => t
                .setValue(this.plugin.settings.showRecent)
                .onChange(async (v) => {
                    this.plugin.settings.showRecent = v;
                    await this.plugin.saveSettings();
                }));

        new obsidian_1.Setting(containerEl)
            .setName("未完成笔记加权")
            .setDesc("同分时让 status: undone 的笔记排更前，并在空输入时一并列出")
            .addToggle((t) => t
                .setValue(this.plugin.settings.markUndone)
                .onChange(async (v) => {
                    this.plugin.settings.markUndone = v;
                    await this.plugin.saveSettings();
                }));

        containerEl.createEl("p", {
            cls: "setting-item-description",
            text: "查询语法：空格分词（全部条件需同时满足）；/运维 按目录过滤；#docker 按标签过滤；@undone / @done / @open / @unopen 按状态过滤。",
        });
    }
}

/* ---------------- 插件入口 ---------------- */

class QuickFindPlugin extends obsidian_1.Plugin {
    async onload() {
        await this.loadSettings();
        this.index = new QuickFindIndex(this);

        // 拼音表预热（不阻塞启动）
        ensurePinyin(this.app, this.manifest.dir);

        const ribbonEl = this.addRibbonIcon("search", "快速查找笔记", () => this.openFinder());
        ribbonEl.addClass("xyblue135-ribbon", "xyblue135-ai");

        this.addCommand({
            id: "open",
            name: "快速查找笔记",
            callback: () => this.openFinder(),
        });

        // 索引失效：文件增删改后，下次打开面板重建
        const dirty = () => this.index.markDirty();
        this.registerEvent(this.app.vault.on("create", dirty));
        this.registerEvent(this.app.vault.on("delete", dirty));
        this.registerEvent(this.app.vault.on("rename", dirty));
        this.registerEvent(this.app.vault.on("modify", dirty));

        this.addSettingTab(new QuickFindSettingTab(this.app, this));
    }

    onunload() {
        this.index = null;
    }

    openFinder() {
        new QuickFindModal(this.app, this).open();
    }

    async loadSettings() {
        this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    }

    async saveSettings() {
        await this.saveData(this.settings);
    }
}

module.exports = QuickFindPlugin;
