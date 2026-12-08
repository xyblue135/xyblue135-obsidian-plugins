/*
 * 离线测试替身：模拟 Obsidian 的 obsidian 模块 + vault + metadataCache。
 * 读真实库（默认 D:\2document\obsidian_data\my_blog\00_docs）的 md 文件构建索引，
 * 不开 Obsidian、不联网。
 */
"use strict";
const fs = require("fs");
const path = require("path");

const VAULT_ROOT = "D:\\2document\\obsidian_data";

/* 极简 frontmatter 解析：只取冒号分隔的 key: value 与 - 开头数组项 */
function parseFrontmatter(text) {
    if (!text.startsWith("---")) return {};
    const end = text.indexOf("\n---", 3);
    if (end < 0) return {};
    const block = text.slice(3, end).split(/\r?\n/);
    const fm = {};
    let currentKey = null;
    for (const raw of block) {
        const line = raw.replace(/\s+$/, "");
        if (!line.trim()) continue;
        const m = /^([A-Za-z0-9_\u4e00-\u9fa5]+)\s*:\s*(.*)$/.exec(line);
        if (m && !/^\s*-/.test(line)) {
            currentKey = m[1];
            const v = m[2].trim();
            if (v === "") fm[currentKey] = [];
            else if (v.startsWith("[") && v.endsWith("]")) {
                fm[currentKey] = v.slice(1, -1).split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
            } else {
                fm[currentKey] = v.replace(/^["']|["']$/g, "");
            }
            continue;
        }
        if (/^\s*-/.test(line) && currentKey) {
            if (!Array.isArray(fm[currentKey])) fm[currentKey] = [];
            fm[currentKey].push(line.replace(/^\s*-\s*/, "").trim().replace(/^["']|["']$/g, ""));
        }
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
    getAbstractFileByPath(p) { return this.getMarkdownFiles().find((f) => f.path === p) || null; }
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
        empty() { this.children.length = 0; return this; },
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
            setTitle(t) { item._title = t; return item; },
            setIcon() { return item; },
            onClick(fn) { item._fn = fn; return item; },
        };
        this.items.push(item);
        if (cb) cb(item);
        return this;
    }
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
    addSlider(cb) { cb({ setLimits() { return this; }, setValue() { return this; }, setDynamicTooltip() { return this; }, onChange() { return this; } }); return this; }
    addToggle(cb) { cb({ setValue() { return this; }, onChange() { return this; } }); return this; }
}

module.exports = {
    Modal, Plugin, PluginSettingTab, Setting, ItemView, Menu, Notice, setIcon, makeEl, FakeLeaf,
    FakeVault, FakeMetadataCache, FakeTFile,
    parseFrontmatter, walkMd, VAULT_ROOT,
};
