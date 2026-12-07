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
}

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

function makeEl() {
    const el = {
        children: [], _cls: new Set(), _text: "",
        empty() { this.children.length = 0; return this; },
        addClass(...c) { c.forEach((x) => this._cls.add(x)); return this; },
        removeClass(...c) { c.forEach((x) => this._cls.delete(x)); return this; },
        toggleClass(c, on) { on ? this._cls.add(c) : this._cls.delete(c); return this; },
        createEl(tag, o) { const e = makeEl(); e.tag = tag; e.settings = o || {}; this.children.push(e); return e; },
        createDiv(o) { return this.createEl("div", o); },
        createSpan(o) { return this.createEl("span", o); },
        setText(t) { this._text = t; return this; },
        setAttr(k, v) { this[k] = v; return this; },
        addEventListener() { },
        appendChild(c) { this.children.push(c); return c; },
        get textContent() { return this._text; },
    };
    return el;
}

class Plugin {
    constructor(app, manifest) {
        this.app = app;
        this.manifest = manifest || { dir: "plugins/00_xyblue135-quick-find" };
        this._data = {};
    }
    async loadData() { return this._data; }
    async saveData(d) { this._data = d; }
    addRibbonIcon() { return { addClass() { } }; }
    addCommand() { }
    addSettingTab() { }
    registerEvent() { }
    registerView() { }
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
    Modal, Plugin, PluginSettingTab, Setting,
    FakeVault, FakeMetadataCache, FakeTFile,
    parseFrontmatter, walkMd, VAULT_ROOT,
};
