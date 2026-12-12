/*
 * 离线测试替身：模拟 Obsidian 的 obsidian 模块 + vault + metadataCache。
 * 读真实库（默认 D:\2document\obsidian_data\my_blog\00_docs）的 md 文件构建索引，
 * 不开 Obsidian、不联网。
 */
"use strict";
const fs = require("fs");
const path = require("path");

const VAULT_ROOT = "D:\\2document\\obsidian_data";

/* 极简 frontmatter 解析：取值风格尽量贴近 YAML / Obsidian 的 metadataCache。
 * 必须支持块标量（AI_qa: |- 这类多行文本），否则格式校验会把 752 篇的问答判成「结构不对」——
 * 那只是替身没解析出来，不是数据有问题。 */
function parseFrontmatter(text) {
    if (!text.startsWith("---")) return {};
    const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
    if (!m) return {};
    const lines = m[1].split(/\r?\n/);
    const fm = {};
    const unquote = (s) => {
        const v = s.trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
            return v.slice(1, -1);
        }
        if (v === "[]") return [];
        if (v === "" || v === "~" || v === "null") return null;
        return v;
    };
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        if (!line.trim() || /^\s*#/.test(line)) { i++; continue; }
        const km = /^([A-Za-z0-9_\u4e00-\u9fa5-]+)\s*:(.*)$/.exec(line);
        if (!km) { i++; continue; }
        const key = km[1];
        const rest = km[2];
        i++;
        /* 块标量：| 或 > （带 +- 修饰符），内容取到第一个不缩进的非空行为止 */
        if (/^\s*[|>][+-]?\s*$/.test(rest)) {
            const buf = [];
            while (i < lines.length && (lines[i] === "" || /^\s/.test(lines[i]))) {
                buf.push(lines[i]);
                i++;
            }
            const indent = buf.reduce((min, l) => (l.trim() ? Math.min(min, l.match(/^\s*/)[0].length) : min), 99);
            fm[key] = buf.map((l) => l.slice(Math.min(indent, l.length))).join("\n").replace(/\s+$/, "");
            continue;
        }
        /* 空值 + 后面跟 "- " 行 = 数组 */
        if (!rest.trim()) {
            const arr = [];
            let j = i;
            while (j < lines.length && /^\s*-\s+/.test(lines[j])) {
                arr.push(unquote(lines[j].replace(/^\s*-\s+/, "")));
                j++;
            }
            if (arr.length) { fm[key] = arr; i = j; continue; }
            fm[key] = null;          // 「键:」= YAML 空值，和 Obsidian 一致
            continue;
        }
        fm[key] = unquote(rest);
    }
    return fm;
}

function walkMd(root) {
    const out = [];
    (function rec(dir) {
        let ents;
        try {
            ents = fs.readdirSync(dir, { withFileTypes: true });
        } catch (e) {
            return;
        }
        for (const e of ents) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) {
                if (e.name === ".obsidian" || e.name === "fu_jian" || e.name === ".git") continue;
                rec(p);
            } else if (e.name.toLowerCase().endsWith(".md")) {
                out.push(p);
            }
        }
    })(root);
    return out;
}

/* 目录替身：真机 TFolder 没有 extension、有 children。空目录也要能被看见靠它。 */
class FakeFolder {
    constructor(relPath) {
        this.path = String(relPath).replace(/\\/g, "/");
        this.name = this.path.slice(this.path.lastIndexOf("/") + 1);
        this.children = [];
        this.type = "folder";
    }
}

class FakeTFile {
    constructor(absPath) {
        const st = fs.statSync(absPath);
        this.path = absPath.slice(VAULT_ROOT.length + 1).replace(/\\/g, "/");
        this.basename = path.basename(absPath, ".md");
        this.extension = "md";
        this.stat = { mtime: st.mtimeMs, size: st.size };
        this._abs = absPath;
    }
}

class FakeVault {
    constructor(rootFolder) {
        this.rootFolder = rootFolder;
        this.adapter = { getResourcePath: (p) => p };
        this._files = null;
        this._fm = new Map();
        this._listeners = {};
    }
    getMarkdownFiles() {
        if (!this._files) {
            const root = path.join(VAULT_ROOT, this.rootFolder);
            this._files = walkMd(root).map((p) => new FakeTFile(p));
        }
        return this._files;
    }
    on() { return {}; }
    off() { return {}; }
    getAbstractFileByPath(p) {
        const file = this.getMarkdownFiles().find((f) => f.path === p);
        if (file) return file;
        /* 目录也要能查（删除笔记是删整个文章目录，不是删 .md） */
        try {
            if (fs.statSync(path.join(VAULT_ROOT, p)).isDirectory()) return { path: p, _dir: true };
        } catch (e) { }
        return null;
    }
    /* getFiles = 全部文件（含非 md / fu_jian 附件），删除确认框靠它统计数量 */
    getFiles() {
        const out = [];
        (function rec(dir) {
            let ents;
            try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
            for (const e of ents) {
                const abs = path.join(dir, e.name);
                if (e.isDirectory()) {
                    if (e.name === ".git") continue;
                    rec(abs);
                } else {
                    out.push({
                        path: abs.slice(VAULT_ROOT.length + 1).replace(/\\/g, "/"),
                        extension: path.extname(e.name).replace(/^\./, ""),
                    });
                }
            }
        })(path.join(VAULT_ROOT, this.rootFolder));
        return out;
    }
    /* trash：测试里只记录「删了谁」，不真删 */
    async trash(target) { (this.trashed = this.trashed || []).push(target.path); return true; }
    /* 真机上这个接口返回「文件 + 目录」全部条目。这里照做：目录用 FakeFolder
     * （没有 extension），用来测「空目录要显示 / .git 与 .trash 不该显示」。 */
    getAllLoadedFiles() {
        const out = this.getMarkdownFiles().slice();
        const seen = new Set();
        const rec = (rel) => {
            let ents;
            try { ents = fs.readdirSync(path.join(VAULT_ROOT, rel), { withFileTypes: true }); } catch (e) { return; }
            for (const e of ents) {
                if (e.name === ".git" || e.name.startsWith(".")) continue;
                const child = rel + "/" + e.name;
                if (!e.isDirectory()) continue;
                if (!seen.has(child)) { seen.add(child); out.push(new FakeFolder(child)); }
                rec(child);
            }
        };
        rec(this.rootFolder);
        return out;
    }
    _fmFor(file) {
        if (!this._fm.has(file.path)) {
            let text = "";
            try { text = fs.readFileSync(file._abs, "utf8"); } catch (e) { }
            this._fm.set(file.path, parseFrontmatter(text));
        }
        return this._fm.get(file.path);
    }
}

class FakeMetadataCache {
    constructor(vault) { this.vault = vault; }
    getFileCache(file) { return { frontmatter: this.vault._fmFor(file) }; }
    on() { return {}; }
    off() { return {}; }
}

function makeEl() {
    const el = {
        children: [], _cls: new Set(), _text: "", style: {}, dataset: {}, attrs: {},
        parent: null, _focused: false,
        /* scrollTop 是「滚动容器」的状态。真 DOM 里把容器清空会让高度归零、
         * scrollTop 被钳到 0 —— 这正是「点一下文件夹，树先弹回顶部」的元凶，
         * 替身必须照样钳，否则测不出这个 bug。 */
        scrollTop: 0,
        empty() { this.children.length = 0; this.scrollTop = 0; return this; },
        /* focus 只记一笔：测「打开弹窗有没有把焦点丢进只读文本框」 */
        focus() { this._focused = true; return this; },
        blur() { this._focused = false; return this; },
        /* 布局替身：测试可以挂 global.__qf_rect(el) 来伪造几何，返回 {top,...}。
         * 不挂时一律返回全 0 —— 插件里对 rect 的调用都会退化成「不用滚动」。 */
        getBoundingClientRect() {
            const hook = global.__qf_rect;
            if (typeof hook === "function") {
                const r = hook(this);
                if (r) return r;
            }
            return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
        },
        addClass(...c) { c.forEach((x) => this._cls.add(x)); return this; },
        removeClass(...c) { c.forEach((x) => this._cls.delete(x)); return this; },
        toggleClass(c, on) { on ? this._cls.add(c) : this._cls.delete(c); return this; },
        hasClass(c) { return this._cls.has(c); },
        /* 真 DOM 的 createEl 会把 opts.cls 落到 classList、opts.text 落到 textContent，
         * 替身也必须照做 —— 否则用 createSpan({cls:"x"}) 建的子元素 hasClass 查不到 */
        createEl(tag, o) {
            const e = makeEl();
            e.tag = tag;
            e.settings = o || {};
            if (e.settings.cls) {
                String(e.settings.cls).split(/\s+/).filter(Boolean).forEach((c) => e._cls.add(c));
            }
            if (e.settings.text != null) e._text = String(e.settings.text);
            e.parent = this;                 // 测「这个按钮在哪个容器里」要看得到父节点
            this.children.push(e);
            return e;
        },
        createDiv(o) { return this.createEl("div", o); },
        createSpan(o) { return this.createEl("span", o); },
        setText(t) { this._text = t; return this; },
        setAttr(k, v) { this.attrs[k] = v; return this; },
        setAttribute(k, v) { this.attrs[k] = v; return this; },
        addEventListener(type, fn) { (this._ev = this._ev || {}); (this._ev[type] = this._ev[type] || []).push(fn); },
        dispatch(type, ev) { for (const fn of ((this._ev || {})[type] || [])) fn(ev || {}); },
        scrollIntoView() { },
        appendChild(c) { this.children.push(c); return c; },
        get textContent() { return this._text; },
        set innerHTML(v) { this._html = v; },
        get innerHTML() { return this._html || ""; },
    };
    return el;
}

class Menu {
    constructor() { this.items = []; Menu.last = this; }
    addItem(cb) {
        const item = {
            _title: "",
            _disabled: false,
            setTitle(t) { item._title = t; return item; },
            setIcon() { return item; },
            setDisabled(v) { item._disabled = !!v; return item; },
            onClick(fn) { item._fn = fn; return item; },
        };
        this.items.push(item);
        if (cb) cb(item);
        return this;
    }
    /* 分隔线也占 item 位（_sep = true），测试按标题找项时要跳过 */
    addSeparator() { this.items.push({ _sep: true, _disabled: false, _title: "" }); return this; }
    showAtMouseEvent() { }
    showAtPosition() { }
}

class ItemView {
    constructor(leaf) {
        this.leaf = leaf;
        this.app = (leaf && leaf.app) || leaf && leaf.view && leaf.view.app || global.__qf_app;
        this.contentEl = makeEl();
        this.containerEl = makeEl();
    }
}

function setIcon() { }
class Notice { constructor(msg) { this.msg = msg; } }

/* ---- 最小可用的 obsidian 模块替身 ---- */

class Modal {
    constructor(app) {
        this.app = app;
        this.contentEl = makeEl();
        this.modalEl = makeEl();
    }
    open() { this.onOpen && this.onOpen(); }
    close() { this.onClose && this.onClose(); }
}

class Plugin {
    constructor(app, manifest) {
        this.app = app;
        this.manifest = manifest || { dir: "plugins/00_xyblue135-files-diy" };
        this._data = {};
        this._views = {};
    }
    async loadData() { return this._data; }
    async saveData(d) { this._data = d; }
    addRibbonIcon() { return { addClass() { } }; }
    addCommand() { }
    addSettingTab() { }
    registerEvent() { }
    registerView(type, cb) { this._views[type] = cb; }
}

/* 假 leaf：setViewState 时用插件注册的构造器建 view 并跑 onOpen */
class FakeLeaf {
    constructor(app) {
        this.app = app;
        this.type = "empty";
        this.view = null;
        this._plugin = null;
    }
    async setViewState(st) {
        this.type = st.type;
        const make = this._plugin && this._plugin._views[st.type];
        if (!make) throw new Error("view 未注册: " + st.type);
        this.view = make(this);
        if (this.view.onOpen) await this.view.onOpen();
        return this;
    }
}

class PluginSettingTab {
    constructor(app, plugin) { this.app = app; this.plugin = plugin; this.containerEl = makeEl(); }
}

class Setting {
    constructor() { }
    setName() { return this; }
    setDesc() { return this; }
    addText(cb) { cb({ setPlaceholder() { return this; }, setValue() { return this; }, onChange() { return this; } }); return this; }
    /* textarea 替身：setValue/onChange 之外，插件还会读 inputEl.rows / readOnly */
    addTextArea(cb) {
        cb({
            setPlaceholder() { return this; },
            setValue(v) { this._v = v; return this; },
            onChange() { return this; },
            inputEl: { rows: 0, readOnly: false },
        });
        return this;
    }
    addButton(cb) {
        const b = {
            _text: "", _cta: false,
            setButtonText(t) { this._text = t; return this; },
            setCta() { this._cta = true; return this; },
            onClick(fn) { this._fn = fn; return this; },
        };
        cb(b);
        (Setting.buttons = Setting.buttons || []).push(b);
        return this;
    }
    addSlider(cb) { cb({ setLimits() { return this; }, setValue() { return this; }, setDynamicTooltip() { return this; }, onChange() { return this; } }); return this; }
    addToggle(cb) { cb({ setValue() { return this; }, onChange() { return this; } }); return this; }
}

module.exports = {
    Modal, Plugin, PluginSettingTab, Setting, ItemView, Menu, Notice, setIcon, makeEl, FakeLeaf,
    FakeVault, FakeMetadataCache, FakeTFile, FakeFolder,
    parseFrontmatter, walkMd, VAULT_ROOT,
};
