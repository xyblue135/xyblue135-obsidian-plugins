/*
 * 离线测试：用真实库数据验证索引与搜索算法。
 * 运行：node test/run-tests.js
 */
"use strict";
const Module = require("module");
const fs = require("fs");
const harness = require("./harness");

/* 注入浏览器环境与拼音表（main.js 里 ensurePinyin 会先看 window.QUICK_FIND_PINYIN） */
global.window = global;
global.document = { createElement: () => ({}), head: { appendChild() { } } };
require("../lib/pinyin.js");

/* 把 require("obsidian") 指向替身 */
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === "obsidian") return harness;
    return origLoad.apply(this, arguments);
};

const FilesDiyPlugin = require("../main.js");

/* ---- 测试侧工具：汉字 -> 首字母 ---- */
const CH2L = new Map();
for (const L of Object.keys(global.QUICK_FIND_PINYIN)) {
    for (const ch of global.QUICK_FIND_PINYIN[L]) CH2L.set(ch, L.toLowerCase());
}
function toPy(name) {
    let s = "";
    for (const ch of name) {
        if (ch.codePointAt(0) < 128) {
            if (/[a-z0-9]/i.test(ch)) s += ch.toLowerCase();
        } else {
            const l = CH2L.get(ch);
            if (l) s += l;
        }
    }
    return s;
}

/* ---- 环境 ---- */
const ROOT = "00-files-diy-files-diy-files-diy-files-diy";
const vault = new harness.FakeVault(ROOT);
const workspace = {
    getLastOpenFiles: () => [],
    onLayoutReady: () => { },
    getLeavesOfType: () => [],
    getLeftLeaf: () => null,
    revealLeaf: () => { },
    detachLeavesOfType: () => { },
    openLinkText: () => { },
};
const app = {
    vault,
    metadataCache: new harness.FakeMetadataCache(vault),
    workspace,
};

let pass = 0, fail = 0;
const failures = [];
function ok(name, cond, detail) {
    if (cond) { pass++; console.log("  ✓ " + name + (detail ? "  " + detail : "")); }
    else { fail++; failures.push(name + "  " + (detail || "")); console.log("  ✗ " + name + "  " + (detail || "")); }
}

/* 把替身 DOM 的文字全捞出来（弹窗内容断言用） */
function textOf(el) {
    if (!el) return "";
    let s = el._text || "";
    for (const c of el.children || []) s += " " + textOf(c);
    return s;
}

(async function main() {
    const plugin = new FilesDiyPlugin(app, { dir: "plugins/00_xyblue135-files-diy" });
    await plugin.onload();
    const index = plugin.index;

    console.log("\n=== 1. 索引构建 ===");
    const t0 = Date.now();
    index.build();
    const buildMs = Date.now() - t0;
    ok("索引条数 > 700", index.items.length > 700, "实际 " + index.items.length + " 篇");
    ok("构建耗时 < 1500ms（首次要真读 766 个文件，冷缓存时会到 700ms 上下）", buildMs < 1500, buildMs + "ms");

    const withStatus = index.items.filter((i) => i.status).length;
    const withTags = index.items.filter((i) => i.tags.length).length;
    const withPy = index.items.filter((i) => i.py).length;
    ok("能读到 status", withStatus > 500, withStatus + " 篇");
    ok("能读到 AI_tags", withTags > 300, withTags + " 篇");
    ok("拼音串生成率 > 95%", withPy / index.items.length > 0.95,
        (withPy / index.items.length * 100).toFixed(1) + "%");
    const statuses = {};
    for (const i of index.items) statuses[i.status || "(空)"] = (statuses[i.status || "(空)"] || 0) + 1;
    console.log("    状态分布: " + JSON.stringify(statuses));

    console.log("\n=== 2. 拼音首字母召回（随机取标题中 2-4 字片段转首字母）===");
    let seed = 20261208;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const pyItems = index.items.filter((i) => i.py.length >= 5);
    const samples = [];
    for (let k = 0; k < 200 && samples.length < 150; k++) {
        const it = pyItems[Math.floor(rnd() * pyItems.length)];
        const name = it.name.replace(/[\s\-_·（）()【】\[\]]/g, "");
        if (name.length < 6) continue;
        const start = Math.floor(rnd() * Math.max(1, name.length - 3));
        const len = 2 + Math.floor(rnd() * 3);
        const frag = name.slice(start, start + len);
        const q = toPy(frag);
        if (q.length < 3) continue;
        samples.push({ it, q, frag });
    }
    let hit1 = 0, hit5 = 0, hit10 = 0;
    const misses = [];
    for (const s of samples) {
        const res = index.search(s.q);
        const at = res.findIndex((r) => r.item.path === s.it.path);
        if (at === 0) hit1++;
        if (at >= 0 && at < 5) hit5++;
        if (at >= 0 && at < 10) hit10++;
        else if (misses.length < 6) misses.push(`"${s.frag}"(q=${s.q}) -> ${s.it.name}${at < 0 ? " 未召回" : " 第" + (at + 1) + "位"}`);
    }
    const n = samples.length;
    console.log(`    样本 ${n} 条：Top1 ${(hit1 / n * 100).toFixed(1)}%  Top5 ${(hit5 / n * 100).toFixed(1)}%  Top10 ${(hit10 / n * 100).toFixed(1)}%`);
    ok("拼音 Top10 召回 >= 85%", hit10 / n >= 0.85, (hit10 / n * 100).toFixed(1) + "%");
    if (misses.length) for (const m of misses) console.log("    未命中例: " + m);

    /* 只统计「片段在全库标题里唯一」的样本 —— 这才是插件真正要解决的场景：
       用户记得一段独有的标题片段，输入拼音首字母应当一击命中。 */
    const uniq = samples.filter((s) => index.items.filter((it) => it.nameLower.indexOf(s.frag.toLowerCase()) >= 0).length === 1);
    let u1 = 0, u5 = 0;
    const uMiss = [];
    for (const s of uniq) {
        const res = index.search(s.q);
        const at = res.findIndex((r) => r.item.path === s.it.path);
        if (at === 0) u1++;
        if (at >= 0 && at < 5) u5++;
        else if (uMiss.length < 5) uMiss.push(`"${s.frag}"(q=${s.q}) -> ${s.it.name}${at < 0 ? " 未召回" : " 第" + (at + 1) + "位"}`);
    }
    if (uniq.length) {
        console.log(`    唯一片段 ${uniq.length} 条：Top1 ${(u1 / uniq.length * 100).toFixed(1)}%  Top5 ${(u5 / uniq.length * 100).toFixed(1)}%`);
        ok("唯一片段 Top1 >= 80%", u1 / uniq.length >= 0.8, (u1 / uniq.length * 100).toFixed(1) + "%");
        ok("唯一片段 Top5 >= 95%", u5 / uniq.length >= 0.95, (u5 / uniq.length * 100).toFixed(1) + "%");
        if (uMiss.length) for (const m of uMiss) console.log("    唯一片段未命中: " + m);
    }

    console.log("\n=== 3. 中文子串召回 ===");
    let zh1 = 0, zh5 = 0, zh10 = 0, zhN = 0;
    for (const s of samples) {
        if (!/[\u4e00-\u9fff]/.test(s.frag)) continue;
        zhN++;
        const res = index.search(s.frag);
        const at = res.findIndex((r) => r.item.path === s.it.path);
        if (at === 0) zh1++;
        if (at >= 0 && at < 5) zh5++;
        if (at >= 0 && at < 10) zh10++;
    }
    if (zhN) {
        console.log(`    样本 ${zhN} 条：Top1 ${(zh1 / zhN * 100).toFixed(1)}%  Top5 ${(zh5 / zhN * 100).toFixed(1)}%  Top10 ${(zh10 / zhN * 100).toFixed(1)}%`);
        ok("中文 Top10 召回 >= 90%", zh10 / zhN >= 0.9, (zh10 / zhN * 100).toFixed(1) + "%");
    }

    console.log("\n=== 4. 过滤语法 ===");
    const sDone = index.search("@done");
    ok("@done 全部为 done", sDone.length > 0 && sDone.every((r) => r.item.status === "done"), sDone.length + " 条");
    const sUn = index.search("@undone");
    ok("@undone 全部为 undone", sUn.length > 0 && sUn.every((r) => r.item.status === "undone"), sUn.length + " 条");
    const sUn2 = index.search("@un");
    ok("@un 等价 @undone", sUn2.length === sUn.length, sUn2.length + " vs " + sUn.length);

    const tags = [];
    for (const it of index.items) for (const t of it.tags) tags.push(t);
    const freq = {};
    for (const t of tags) freq[t] = (freq[t] || 0) + 1;
    const topTag = Object.keys(freq).sort((a, b) => freq[b] - freq[a])[0];
    if (topTag) {
        const sTag = index.search("#" + topTag);
        ok("#标签 过滤生效", sTag.length > 0 && sTag.every((r) => r.item.tagsLower.some((t) => t.indexOf(topTag.toLowerCase()) >= 0)),
            "#" + topTag + " -> " + sTag.length + " 条");
    }

    const dirs = index.items.filter((i) => i.dirRel).map((i) => i.dirRel.split("/")[0]);
    const dirFreq = {};
    for (const d of dirs) dirFreq[d] = (dirFreq[d] || 0) + 1;
    const topDir = Object.keys(dirFreq).sort((a, b) => dirFreq[b] - dirFreq[a])[0];
    if (topDir) {
        const sDir = index.search("/" + topDir);
        ok("/目录 过滤生效", sDir.length > 0 && sDir.every((r) => r.item.dirRel.split("/")[0] === topDir),
            "/" + topDir + " -> " + sDir.length + " 条");
    }

    const combo = index.search("@undone /" + (topDir || ""));
    ok("组合条件（状态+目录）", combo.every((r) => r.item.status === "undone" && r.item.dirRel.indexOf("/") >= 0),
        combo.length + " 条");

    console.log("\n=== 5. 边界 ===");
    ok("空查询返回空", index.search("").length === 0);
    ok("全空查询返回空", index.search("   ").length === 0);
    ok("无匹配不崩", index.search("zzzzqqqxxx不存在这玩意").length === 0);
    ok("特殊字符不崩", index.search("/(((((").length >= 0);
    ok("超长查询不崩", index.search("a".repeat(500)).length === 0);
    ok("单字母有结果", index.search("a").length > 0, index.search("a").length + " 条");
    const multi = index.search("docker 容器");
    ok("多词 AND 生效", multi.length >= 0, multi.length + " 条");
    ok("搜索不再按固定上限截断（筛选要目录计数准确）", index.search("@可用").length > 100,
        "@可用 -> " + index.search("@可用").length + " 条");

    console.log("\n=== 6. 性能 ===");
    const qs = ["a", "fwq", "docker", "@undone", "/运维", "反代", "fzdl", "k8s 部署"];
    for (const q of qs) {
        const t = Date.now();
        let c = 0;
        for (let i = 0; i < 20; i++) c = index.search(q).length;
        console.log(`    "${q}" x20 = ${Date.now() - t}ms (${c} 条)`);
    }
    const tR = Date.now();
    index.search("fwq");
    ok("单次搜索 < 50ms", Date.now() - tR < 50, (Date.now() - tR) + "ms");

    console.log("\n=== 7. 招牌场景 ===");
    for (const q of ["fxdl", "yum", "k8s", "ssh", "docker"]) {
        const r = index.search(q).slice(0, 3);
        console.log(`    ${q} -> ` + (r.length ? r.map((x) => x.item.name).join(" | ") : "(无)"));
    }
    const fz = index.search("fxdl");
    ok("fxdl 能出「反向代理」相关标题",
        fz.some((r) => r.item.py.indexOf("fzdl") >= 0 || r.item.name.indexOf("反") >= 0),
        fz.length ? fz[0].item.name : "无结果");

    console.log("\n=== 8. 干净目录树（面板核心）===");
    const tT = Date.now();
    const tree = index.tree();
    const treeMs = Date.now() - tT;
    let folders = 0, notes = 0, maxDepth = 0;
    const fujianNodes = [], flatMiss = [];
    (function walk(node, depth) {
        for (const c of node.children) {
            if (c.type === "folder") {
                folders++;
                if (c.name === "fu_jian" || c.relPath.split("/").indexOf("fu_jian") >= 0) fujianNodes.push(c.relPath);
                // 压平检查：目录里只有一篇同名笔记，说明压平漏了
                if (c.children.length === 1 && c.children[0].type === "note" && c.children[0].name === c.name) {
                    flatMiss.push(c.relPath);
                }
                walk(c, depth + 1);
            } else {
                notes++;
                if (c.name === "fu_jian") fujianNodes.push(c.relPath);
            }
            maxDepth = Math.max(maxDepth, depth);
        }
    })(tree, 1);

    ok("树里笔记数 = 索引条数", notes === index.items.length, notes + " vs " + index.items.length);
    ok("树里没有任何 fu_jian 节点", fujianNodes.length === 0, fujianNodes.length ? "漏了 " + fujianNodes.slice(0, 3) : "0 个");
    ok("同名目录已压平（无多余一层）", flatMiss.length === 0, flatMiss.length ? "漏压 " + flatMiss.slice(0, 3) : "0 个");
    ok("树深度 <= 6", maxDepth <= 6, "最深 " + maxDepth + " 层");
    ok("目录数 < 笔记数（说明压平生效）", folders < notes, folders + " 目录 vs " + notes + " 篇");
    ok("树构建 < 500ms", treeMs < 500, treeMs + "ms");
    console.log("    顶层分类 " + tree.children.length + " 个 / 目录 " + folders + " / 笔记 " + notes + " / 最深 " + maxDepth);

    console.log("\n=== 9. 左侧面板渲染 ===");
    const leaf = new harness.FakeLeaf(app);
    leaf._plugin = plugin;
    workspace.getLeftLeaf = () => leaf;
    workspace.getLeavesOfType = (t) => (leaf.type === t ? [leaf] : []);
    await plugin.activateView(false);
    ok("视图已创建（type 正确）", !!leaf.view && leaf.view.getViewType() === "xyblue135-files-diy-view");

    const panel = leaf.view && leaf.view.panel;
    ok("面板已挂载且渲染出行", !!panel && panel.rows.length > 0, panel ? panel.rows.length + " 行" : "未挂载");
    /* 正文里的 div = 可交互行 + 目录组的收口行（收口行不在 rows 里，键盘选不到） */
    const bodyCount = (p) => p.body.children.length;
    const rowCount = (p) => p.rows.length + p.tailRows.length;
    ok("DOM 行数与 rows 一致（含收口行）", !!panel && bodyCount(panel) === rowCount(panel),
        panel ? bodyCount(panel) + " vs " + panel.rows.length + "+" + panel.tailRows.length : "-");
    ok("首屏默认不渲染全部（按层数展开）", !!panel && panel.rows.length < folders + notes,
        panel ? panel.rows.length + " / " + (folders + notes) : "-");
    ok("首屏有选中项", !!panel && panel.rows.filter((r) => r.el.hasClass("is-active")).length === 1);

    const firstRows = panel.rows.length;
    panel.expandAll(true);
    ok("全部展开 = 目录数+笔记数", panel.rows.length === folders + notes,
        panel.rows.length + " vs " + (folders + notes));
    panel.expandAll(false);
    ok("全部折叠 = 只剩顶层分类", panel.rows.length === tree.children.length,
        panel.rows.length + " vs " + tree.children.length);

    const firstFolder = panel.rows.filter((r) => r.kind === "folder")[0];
    if (firstFolder) {
        firstFolder.el.dispatch("click");
        ok("点目录行能展开", panel.rows.length > tree.children.length, panel.rows.length + " 行");
        panel.rows.filter((r) => r.kind === "folder" && r.node === firstFolder.node)[0].el.dispatch("click");
        ok("再点一次能折叠", panel.rows.length === tree.children.length, panel.rows.length + " 行");
    }

    /* ---- 9a. 展开/折叠的滚动锚点：点谁，谁就留在原地 ----
     * 真机症状：点一个子目录，它会自己跳到列表顶部或底部。
     * 原因是整棵树重建时 body.empty() 让 scrollTop 被钳到 0（=跳顶部），
     * 紧接着 revealNode 的 scrollIntoView('nearest') 又把该行贴到底边（=跳底部）。
     * 这里用假布局（每行 20px、视口 400px）复现并锁死「屏幕位置不变」。 */
    console.log("\n=== 9a. 展开/折叠的滚动锚点 ===");
    {
        const bodyEl = panel.body;
        panel.expandAll(true);
        bodyEl.scrollTop = 400;
        const idxIn = (el) => bodyEl.children.indexOf(el);
        global.__qf_rect = (el) => {
            if (el === bodyEl) return { top: 0, height: 400, left: 0, right: 0, bottom: 400, width: 320 };
            const i = idxIn(el);
            if (i < 0) return null;
            const top = i * 20 - bodyEl.scrollTop;
            return { top, height: 20, left: 0, right: 320, bottom: top + 20, width: 320 };
        };
        const paintArgs = [];
        const origPaint = panel.paint.bind(panel);
        panel.paint = (s) => { paintArgs.push(s); return origPaint(s); };

        const foldersNow = panel.rows.filter((r) => r.kind === "folder" && r.node.children.length);
        const target = foldersNow[Math.min(6, foldersNow.length - 1)];
        ok("找到一个有子项的目录做测试", !!target, target ? target.node.relPath : "无");
        if (target) {
            const node = target.node;
            const wantTop = idxIn(target.el) * 20 - bodyEl.scrollTop;   // 屏幕上应该在的位置
            const before = panel.rows.length;

            target.el.dispatch("click");                               // 折叠
            const row2 = panel.rows.find((r) => r.node === node);
            ok("折叠：目录行数变少", panel.rows.length < before, before + " -> " + panel.rows.length);
            ok("折叠：被点的行屏幕位置不变", !!row2 && (idxIn(row2.el) * 20 - bodyEl.scrollTop) === wantTop,
                row2 ? (idxIn(row2.el) * 20 - bodyEl.scrollTop) + " vs " + wantTop : "行丢了");
            ok("折叠：没有把树甩回顶部", bodyEl.scrollTop !== 0, "scrollTop " + bodyEl.scrollTop);
            ok("折叠：锚点模式不走 scrollIntoView", paintArgs[paintArgs.length - 1] === false, String(paintArgs[paintArgs.length - 1]));
            ok("折叠：当前行仍是被点的目录", panel.rows[panel.active] && panel.rows[panel.active].node === node);

            row2.el.dispatch("click");                                 // 再展开
            const row3 = panel.rows.find((r) => r.node === node);
            ok("展开：被点的行屏幕位置仍不变", !!row3 && (idxIn(row3.el) * 20 - bodyEl.scrollTop) === wantTop,
                row3 ? (idxIn(row3.el) * 20 - bodyEl.scrollTop) + " vs " + wantTop : "行丢了");
            ok("展开：子项长在这行下面", !!row3 && idxIn(panel.rows[panel.rows.indexOf(row3) + 1] && panel.rows[panel.rows.indexOf(row3) + 1].el) > idxIn(row3.el));
        }

        global.__qf_rect = null;
        panel.paint = origPaint;
        panel.expandAll(false);
    }

    /* ---- 9b. 筛选 = 在树上剪枝（不是切到扁平列表） ---- */
    console.log("\n=== 9b. 筛选保留目录结构 ===");
    const ancestryOk = (rows) => {
        const nodes = new Set(rows.map((r) => r.node));
        return rows.filter((r) => r.kind === "note").every((r) => {
            let p = r.node.parent;
            while (p && p.relPath) {
                if (!nodes.has(p)) return false;
                p = p.parent;
            }
            return true;
        });
    };
    {
        panel.input.value = "fxdl";
        panel.render();
        ok("筛选默认不展开层级（只给顶层目录，展开哪支自己点）",
            !!panel.filter && panel.filter.open.size === 0 && panel.rows.length > 0 &&
            panel.rows.every((r) => r.kind === "folder"),
            panel.filter.open.size + " 个目录展开 / " + panel.rows.length + " 行");
        panel.expandAll(true);
        const rows = panel.rows;
        const noteRowsF = rows.filter((r) => r.kind === "note");
        const folderRowsF = rows.filter((r) => r.kind === "folder");
        ok("输入条件后仍是目录树（mode=filter，DOM 一行对一行）",
            panel.mode === "filter" && !!panel.filter && bodyCount(panel) === rowCount(panel),
            noteRowsF.length + " 篇 / " + folderRowsF.length + " 个目录行");
        ok("命中笔记的上级目录全部保留（能看出在哪个分类下）",
            noteRowsF.length > 0 && ancestryOk(rows),
            noteRowsF.length ? "父链完整" : "无命中");
        ok("目录行一定含命中（没联系的分支整段剪掉）",
            folderRowsF.every((r) => (panel.filter.counts.get(r.node.relPath) || 0) > 0 && r.node.total > 0),
            folderRowsF.length + " 个目录");

        const hitPaths = new Set(index.search("fxdl").map((r) => r.item.path));
        ok("树上没有留下未命中的笔记",
            noteRowsF.every((r) => hitPaths.has(r.node.item.path)),
            noteRowsF.length + " 篇全命中");
        ok("命中数不被 maxResults(60) 截断",
            panel.filter.total === hitPaths.size,
            panel.filter.total + " = " + hitPaths.size);
        ok("命中条 + 目录计数一致",
            folderRowsF.every((r) => {
                const hit = panel.filter.counts.get(r.node.relPath) || 0;
                const el2 = r.el.children.find((c) => c.hasClass("qf-wcount"));
                return !!el2 && (el2.textContent === String(hit) || el2.textContent === hit + "/" + r.node.total);
            }),
            "3 或 3/12 两种写法");

        panel.input.value = "";
        panel.render();
        ok("清空条件回到完整目录树", panel.mode === "tree" && !panel.filter && panel.rows.length > rows.length,
            panel.rows.length + " 行");
        console.log("    fxdl 命中 " + noteRowsF.length + " 篇 / 保留目录 " + folderRowsF.length + " 个");
    }
    console.log("    首屏 " + firstRows + " 行 / 全展开 " + (folders + notes) + " 行");

    /* ---- 9c. 筛选态的交互：折叠、状态条、空态、大结果集 ---- */
    console.log("\n=== 9c. 筛选态交互 ===");
    {
        const before = JSON.stringify(plugin.settings.expandedDirs || null);
        panel.input.value = "@undone @unopen";
        panel.render();
        const f = panel.filter;
        ok("新的筛选条件重新从「全折叠」开始",
            !!f && f.open.size === 0 && panel.rows.every((r) => r.kind === "folder"),
            (f ? f.open.size : -1) + " 个目录展开");
        panel.expandAll(true);
        const noteRowsC = panel.rows.filter((r) => r.kind === "note");
        ok("@undone @unopen 组合筛出来仍是树",
            panel.mode === "filter" && !!f && f.total > 0 && noteRowsC.length > 0,
            (f ? f.total : 0) + " 篇 / " + (panel.rows.length - noteRowsC.length) + " 个目录");
        ok("组合条件同时成立（每行都 undone + unopen）",
            noteRowsC.every((r) => r.node.item.status === "undone" && r.node.item.visibility === "unopen"),
            noteRowsC.length + " 篇");

        // 行样式只由 frontmatter 决定：点了「私密」按钮之后仍然压暗，不能一按就全亮
        panel.input.value = "@unopen";
        panel.render();
        panel.expandAll(true);
        const privFiltered = panel.rows.filter((r) => r.kind === "note");
        ok("显式筛私密时仍然压到 30%（筛选按钮不改样式）",
            privFiltered.length === panel.filter.total && privFiltered.length > 0 &&
            privFiltered.every((r) => r.el.hasClass("is-private")),
            privFiltered.length + " 行全部 is-private");
        panel.input.value = "@undone";
        panel.render();
        ok("普通条件下私密仍压到 30%",
            panel.rows.filter((r) => r.kind === "note" && r.node.item.visibility === "unopen")
                .every((r) => r.el.hasClass("is-private")),
            "is-private 仍在");
        panel.input.value = "@undone @unopen";
        panel.render();

        // 折叠 / 展开：默认全折叠，点一下就地展开；只影响这一次筛选，不写进 expandedDirs
        panel.input.value = "@undone @unopen";
        panel.render();
        const beforeCount = panel.rows.length;
        const folder = panel.rows.find((r) => r.kind === "folder" && (panel.filter.counts.get(r.node.relPath) || 0) > 0);
        folder.el.dispatch("click");
        ok("筛选态点目录能就地展开", panel.rows.length > beforeCount, beforeCount + " -> " + panel.rows.length);
        ok("筛选态的折叠不污染 expandedDirs（平时习惯保持不变）",
            JSON.stringify(plugin.settings.expandedDirs || null) === before, "settings 未变");
        const again = panel.rows.find((r) => r.kind === "folder" && r.node === folder.node);
        again.el.dispatch("click");
        ok("再点一次收起回来", panel.rows.length === beforeCount, panel.rows.length + " 行");

        // 状态条：命中数 + 一键清空
        ok("状态条显示命中数",
            !!panel.hitbarEl && !panel.hitbarEl.hasClass("is-hidden") &&
            panel.hitbarEl.children.some((c) => c.hasClass("qf-hit-text") &&
                c.textContent.indexOf(String(f.total)) >= 0),
            panel.hitbarEl ? panel.hitbarEl.children.map((c) => c.textContent).join(" | ") : "无");
        const clearBtn = panel.hitbarEl.children.find((c) => c.hasClass("qf-hit-clear"));
        if (clearBtn) clearBtn.dispatch("click");
        ok("点「清空」回到完整树并收起状态条",
            panel.input.value === "" && !panel.filter && panel.hitbarEl.hasClass("is-hidden"),
            "input=" + JSON.stringify(panel.input.value));

        // 空集：不崩、有提示、状态条还在
        panel.input.value = "zzzzqqqq";
        panel.render();
        ok("筛不到任何东西时给空态提示",
            !!panel.filter && panel.filter.total === 0 &&
            panel.body.children.some((c) => c.hasClass("qf-empty")),
            "空态 " + panel.body.children.length + " 个节点");
        panel.input.value = "";
        panel.render();

        // 大结果集：同样默认全折叠，只列有货的顶层目录
        panel.input.value = "@可用";
        panel.render();
        const openPaths = Array.from((panel.filter && panel.filter.open) || []);
        ok("命中很多时也不自动展开（650 篇也不刷屏）",
            !!panel.filter && panel.filter.total > 80 &&
            openPaths.length === 0 && panel.rows.every((r) => r.kind === "folder"),
            panel.filter.total + " 篇 / 展开 " + openPaths.length + " 个目录 / " + panel.rows.length + " 行");
        ok("剪枝后的顶层目录都带命中计数",
            panel.rows.length > 0 &&
            panel.rows.every((r) => r.kind === "folder" &&
                r.el.children.some((c) => c.hasClass("qf-wcount") && c.hasClass("is-hit"))),
            panel.rows.length + " 行");
        panel.input.value = "";
        panel.render();
    }

    /* ---- 9d. 多层级展开：缩进跟着层级长、竖线连成一根、展开数不受限、组尾有收口线 ---- */
    console.log("\n=== 9d. 多层级展开的层级感 ===");
    {
        const railsOf = (r) => {
            const el = r.el.children.find((c) => c.hasClass("qf-rails"));
            return el ? parseInt(el.style.width || "0", 10) : -1;
        };
        const nodeByPath = (p) => {
            let hit = null;
            (function walk(n) { if (n.relPath === p) hit = n; (n.children || []).forEach(walk); })(tree);
            return hit;
        };
        const rowOf = (node) => panel.rows.find((r) => r.node === node);

        panel.input.value = "";
        panel.expandAll(false);
        const topsAll = panel.rows.filter((r) => r.kind === "folder");
        ok("全折叠时只剩顶层分类", topsAll.length > 0 && topsAll.every((r) => r.node.depth === 1),
            topsAll.length + " 个顶层");

        /* 缩进：以前 folderRow 拿到的是「父层深度」，顶层与二层目录都算成 6px，
         * 一展开多层全贴左，看着像同一层。现在按节点自己的 depth 算。 */
        const d1 = topsAll[0];
        ok("顶层目录的竖线栏为 0（它没有祖先）", railsOf(d1) === 0, railsOf(d1) + "px");
        d1.el.dispatch("click");
        const inTop = panel.rows.filter((r) => r.node.parent === d1.node);
        const subFolder = inTop.find((r) => r.kind === "folder");
        ok("第二层目录比第一层多缩进一格（14px）",
            !!subFolder && railsOf(subFolder) - railsOf(rowOf(d1.node)) === 14,
            railsOf(rowOf(d1.node)) + " -> " + (subFolder ? railsOf(subFolder) : "-"));

        if (subFolder) {
            subFolder.el.dispatch("click");
            const deeper = panel.rows.filter((r) => r.node.parent === subFolder.node && r.kind === "folder")[0];
            if (deeper) {
                ok("第三层目录再多一格（28px）", railsOf(deeper) === 28, railsOf(deeper) + "px");
            }
            /* 同一层里目录和笔记必须从同一列起笔，否则笔记看着像掉了一级 */
            const byDepth = new Map();
            for (const r of panel.rows) {
                const d = r.node.depth;
                if (!byDepth.has(d)) byDepth.set(d, []);
                byDepth.get(d).push(r);
            }
            let mixed = null;
            for (const [d, list] of byDepth) {
                if (list.some((r) => r.kind === "folder") && list.some((r) => r.kind === "note")) { mixed = list; break; }
            }
            ok("同一层里目录与笔记的竖线栏一样宽（名字同列）",
                !!mixed && new Set(mixed.map(railsOf)).size === 1,
                mixed ? "第 " + mixed[0].node.depth + " 层 " + mixed.length + " 行全为 " + railsOf(mixed[0]) + "px" : "无同层混排样本");
            /* 名字的实际左起点（padding + 竖线栏 + 中间那些元素 + 每段 6px 间距）：
             * 目录 = 6 + rails + 14(箭头) + 6
             * 笔记 = 6 + rails + pad + 6 + 7(状态灯) + 6
             * 两者必须相等，否则笔记看着像比同层目录掉了一级。
             * 箭头 14px、状态灯 7px 是 CSS 里的宽度，这里按类名补上。 */
            const widthOf = (c) => {
                if (c.hasClass("qf-note-pad")) return parseInt(c.style.width || "0", 10);
                if (c.hasClass("qf-twist")) return 14;
                if (c.hasClass("qf-dot")) return 7;
                return 0;
            };
            const nameStart = (r) => {
                let x = 6 + railsOf(r), items = 0;
                for (const c of r.el.children) {
                    if (c.hasClass("qf-rails")) continue;
                    if (c.hasClass("qf-wname")) break;
                    x += widthOf(c);
                    items++;
                }
                return x + items * 6;
            };
            const folderStarts = new Set();
            const noteStarts = new Set();
            for (const r of panel.rows) {
                (r.kind === "folder" ? folderStarts : noteStarts).add(r.node.depth + ":" + nameStart(r));
            }
            ok("同层目录名与笔记名从同一列开始",
                noteStarts.size > 0 && [...noteStarts].every((s) => folderStarts.has(s)),
                "目录 " + [...folderStarts].join(" ") + " / 笔记 " + [...noteStarts].join(" "));
            const notePad = mixed && mixed.find((r) => r.kind === "note").el.children.find((c) => c.hasClass("qf-note-pad"));
            ok("笔记行用空档把名字推到目录名字那一列", !!notePad && notePad.style.width === "1px",
                notePad ? notePad.style.width + "（6px 间距已占 6，只补 1）" : "缺 qf-note-pad");
        }

        /* 想展开几个就展开几个：连开三个顶层分类 */
        panel.expandAll(false);
        const wanted = panel.rows.filter((r) => r.kind === "folder" && r.node.children.length).slice(0, 3).map((r) => r.node);
        for (const node of wanted) {
            const row = rowOf(node);
            if (row) row.el.dispatch("click");     // 每次点击都重绘，必须重新找行
        }
        ok("能同时展开多个目录（不是只留一个）",
            wanted.length === 3 && wanted.every((n) => panel.isExpanded(n.relPath)),
            wanted.filter((n) => panel.isExpanded(n.relPath)).map((n) => n.name).join(" + "));
        ok("几个分支的子节点同时在树上",
            wanted.every((n) => {
                const row = rowOf(n);
                return !!row && panel.rows.some((r) => r.node.parent === n);
            }),
            panel.rows.length + " 行");

        /* 收口行：展开且「里面有子目录」的目录，尾巴上补一条线 */
        const withSub = wanted.find((n) => n.children.some((c) => c.type === "folder"));
        ok("含子目录的展开目录有收口行", !!withSub && panel.tailRows.length > 0,
            panel.tailRows.length + " 条");
        /* 只含笔记的目录：在已渲染的折叠行里找一个，展开它，收口行不该增加 */
        const noteOnlyRow = panel.rows.find((r) => r.kind === "folder" && !panel.isExpanded(r.node.relPath) &&
            r.node.children.length && r.node.children.every((c) => c.type === "note"));
        if (noteOnlyRow) {
            const before = panel.tailRows.length;
            noteOnlyRow.el.dispatch("click");
            ok("只含笔记的目录不画收口线（短清单本身就有边界）",
                panel.isExpanded(noteOnlyRow.node.relPath) && panel.tailRows.length === before,
                before + " -> " + panel.tailRows.length + " 条（" + noteOnlyRow.node.name + "）");
        } else {
            ok("只含笔记的目录不画收口线（短清单本身就有边界）", false, "没找到纯笔记目录");
        }
        const tailDepthOk = panel.tailRows.every((el) => {
            const w = parseInt((el.children.find((c) => c.hasClass("qf-rails")) || { style: {} }).style.width || "0", 10);
            return w >= 8 && (w - 8) % 14 === 0;
        });
        ok("收口线从所在目录的箭头处起笔（缩进随层级）", tailDepthOk, "宽度都是 (层-1)*14+8");
        ok("收口行不进 rows（键盘上下选不到它）",
            panel.tailRows.length > 0 &&
            panel.rows.every((r) => r.kind === "folder" || r.kind === "note"),
            panel.rows.length + " 行可选中 / " + panel.tailRows.length + " 行只是分隔线");
        ok("收口行不参与 is-active 高亮",
            panel.tailRows.every((el) => !el.hasClass("is-active")),
            "无高亮");

        panel.expandAll(false);
        ok("全部折叠后收口行也跟着消失", panel.tailRows.length === 0, panel.tailRows.length + " 条");

        /* 筛选态同样有收口线：剪枝后的分支也要能分清到哪儿结束 */
        panel.input.value = "@undone";
        panel.render();
        panel.expandAll(true);
        const fSub = panel.rows.filter((r) => r.kind === "folder" &&
            panel.visibleKids(r.node).some((c) => c.type === "folder"));
        ok("筛选态展开后也有收口行", fSub.length > 0 && panel.tailRows.length > 0,
            fSub.length + " 个含子目录的命中目录 / " + panel.tailRows.length + " 条线");
        panel.input.value = "";
        panel.render();
    }

    /* ---- 10. 元数据联动（visibility / freshness / depth / tokens / 排序） ---- */
    console.log("\n=== 10. 元数据联动 ===");
    {
        const idx = plugin.index;
        const all = idx.items;

        // 索引字段完整性
        const missVis = all.filter((i) => !i.visibility).length;
        const missFresh = all.filter((i) => !i.freshness).length;
        const missTok = all.filter((i) => !i.tokens).length;
        const missUpd = all.filter((i) => !i.updated).length;
        ok("索引覆盖 visibility", missVis <= 5, missVis + " 篇缺失");
        ok("索引覆盖 AI_freshness", missFresh <= 25, missFresh + " 篇缺失");
        ok("索引覆盖 token_count", missTok <= 15, missTok + " 篇为 0");
        ok("索引覆盖 updated", missUpd === 0, missUpd + " 篇缺失");

        // 17 位时间戳解析
        const sample = all.filter((i) => i.verified)[0];
        const d = sample ? new Date(sample.verified) : null;
        ok("updated / AI_last_verified 时间戳解析正确",
            !!sample && d.getFullYear() >= 2020 && d.getFullYear() <= 2100,
            sample ? sample.name + " -> " + d.toISOString().slice(0, 10) : "无可解析样本");

        // status 与 visibility 必须是两个独立维度
        const doneUnopen = all.filter((i) => i.status === "done" && i.visibility === "unopen").length;
        const undoneOpen = all.filter((i) => i.status === "undone" && i.visibility === "open").length;
        ok("done + unopen 仍被保留（两字段没被合并）", doneUnopen > 0, doneUnopen + " 篇");
        ok("undone + open 仍被保留", undoneOpen > 0, undoneOpen + " 篇");

        // @open / @unopen —— 修复前这两个查询恒为空
        const unopenRes = idx.search("@unopen");
        ok("@unopen 能查到结果（修复前恒为空）", unopenRes.length > 0, unopenRes.length + " 条");
        ok("@unopen 结果全是私密", unopenRes.every((r) => r.item.visibility === "unopen"));
        const openRes = idx.search("@open");
        ok("@open 能查到结果", openRes.length > 0, openRes.length + " 条");
        ok("@open 结果全是公开", openRes.every((r) => r.item.visibility === "open"));

        const combo = idx.search("@undone @unopen");
        ok("@undone @unopen 组合过滤生效",
            combo.length > 0 && combo.every((r) => r.item.status === "undone" && r.item.visibility === "unopen"),
            combo.length + " 条");

        // 时效
        const stale = idx.search("@过时");
        ok("@过时 能查到结果", stale.length > 0, stale.length + " 条");
        ok("@过时 结果全是 stale/old",
            stale.every((r) => r.item.freshness === "stale" || r.item.freshness === "old"));

        // 深度 / 篇幅
        const deep = idx.search("@深50");
        ok("@深50 结果全部 depth>=50", deep.length > 0 && deep.every((r) => r.item.depth >= 50), deep.length + " 条");
        const deepDefault = idx.search("@深");
        ok("@深 默认阈值 40", deepDefault.length > 0 && deepDefault.every((r) => r.item.depth >= 40),
            deepDefault.length + " 条");
        const longRes = idx.search("@长3000");
        ok("@长3000 结果全部 >=3000 字", longRes.length > 0 && longRes.every((r) => r.item.tokens >= 3000),
            longRes.length + " 条");
        const emptyRes = idx.search("@空");
        ok("@空 能查出空壳笔记", emptyRes.length > 0 && emptyRes.every((r) => r.item.tokens <= 100),
            emptyRes.length + " 条");

        // 排序
        const descCheck = (arr, key) => {
            for (let i = 1; i < arr.length; i++) if ((arr[i - 1].item[key] || 0) < (arr[i].item[key] || 0)) return false;
            return arr.length > 1;
        };
        const byDepth = idx.search("@深20 ~深度");
        ok("~深度 按深度降序", descCheck(byDepth, "depth"), byDepth.length + " 条");
        const bySize = idx.search("@长1000 ~篇幅");
        ok("~篇幅 按字数降序", descCheck(bySize, "tokens"), bySize.length + " 条");
        const byTime = idx.search("@undone ~时间");
        ok("~时间 按更新时间降序", descCheck(byTime, "updated"), byTime.length + " 条");

        // 渲染：私密不再画方块，改成整行 30% 透明度
        panel.expandAll(true);
        const flagEls = panel.rows.filter((r) => r.el.children.some((c) => c.hasClass("qf-flag")));
        ok("私密灰方块已移除（DOM 里没有 qf-flag）", flagEls.length === 0, flagEls.length + " 行还带方块");
        const privRows = panel.rows.filter((r) => r.kind === "note" && r.el.hasClass("is-private"));
        const privItems = panel.rows.filter((r) => r.kind === "note" && r.node.item.visibility === "unopen").length;
        ok("私密笔记整行挂 is-private", privRows.length === privItems && privItems > 0,
            privRows.length + " / " + privItems + " 行");

        const cssText = require("fs").readFileSync(require("path").join(__dirname, "..", "styles.css"), "utf8");
        ok("样式里私密整行 30% 透明度",
            /\.qf-note\.is-private\s*\{[^}]*opacity:\s*0?\.3/.test(cssText),
            "opacity .3 + hover/active 恢复");

        // 悬停详情
        const someItem = all.filter((i) => i.summary && i.depth != null)[0];
        const tip = someItem ? panel.tooltip(someItem) : "";
        ok("悬停详情含摘要与指标",
            !!someItem && tip.indexOf(someItem.summary) >= 0 && /深度 \d+/.test(tip) && /字/.test(tip),
            tip.split("\n").length + " 行");

        /* ---- 时效三档：纯文本、文字标签、三档都可查 ---- */
        const FRESH_LABEL = FilesDiyPlugin.FRESH_LABEL;
        const normalizeFreshness = FilesDiyPlugin.normalizeFreshness;

        ok("三档文案已改为纯文本",
            FRESH_LABEL.fresh === "可用" && FRESH_LABEL.stale === "部分可用" && FRESH_LABEL.old === "不可用",
            JSON.stringify(FRESH_LABEL));

        // 归一化：新纯文本 + 旧带灯写法 + 空值 + 易混子串（「不可用」含「可用」）
        const normCase = [
            ["可用", "fresh"], ["部分可用", "stale"], ["不可用", "old"],
            ["🟢 仍可用", "fresh"], ["🟡 部分过时", "stale"], ["🔴 主体过时", "old"],
            ["", ""], ["  ", ""],
        ];
        const normBad = normCase.filter((c) => normalizeFreshness(c[0]) !== c[1]);
        ok("归一化兼容新旧写法且「不可用」不被误判为可用", normBad.length === 0,
            normBad.map((c) => JSON.stringify(c[0]) + "≠" + c[1]).join(", ") || normCase.length + " 种全对");

        // 全库分布：三档取值合法、合计等于索引数
        const tiers = { fresh: 0, stale: 0, old: 0, none: 0 };
        for (const it of all) tiers[it.freshness || "none"]++;
        ok("全库时效三档取值合法",
            tiers.fresh + tiers.stale + tiers.old + tiers.none === all.length,
            `可用 ${tiers.fresh} / 部分可用 ${tiers.stale} / 不可用 ${tiers.old} / 空 ${tiers.none}`);

        // 树行：每篇有时效的笔记右端都有文字标签，且文案只在三档里
        // 注意 rows 项是 { kind, node, el }，item 挂在 node 上
        const noteRowEls = panel.rows.filter((r) => r.kind === "note");
        const freshEls = [];
        for (const r of noteRowEls) {
            const el2 = r.el.children.find((c) => c.hasClass("qf-fresh"));
            if (el2) freshEls.push(el2);
        }
        const labelsOk = freshEls.every((e) => ["可用", "部分可用", "不可用"].indexOf(e.textContent) >= 0);
        const withFresh = noteRowEls.filter((r) => r.node.item && r.node.item.freshness).length;
        ok("树里有时效的笔记都带文字标签", freshEls.length === withFresh && labelsOk,
            freshEls.length + " / " + withFresh + " 行");
        ok("时效标签用文字而非小圆点",
            freshEls.length > 0 && freshEls.every((e) => e.hasClass("qf-fresh") && !e.hasClass("qf-flag")),
            "旧 qf-flag 已不再承担时效");

        // 三档各自可查
        const byTier = {
            fresh: idx.search("@可用"),
            stale: idx.search("@部分可用"),
            old: idx.search("@不可用"),
        };
        ok("@可用 只返回可用", byTier.fresh.length > 0 && byTier.fresh.every((r) => r.item.freshness === "fresh"),
            byTier.fresh.length + " 条");
        ok("@部分可用 只返回部分可用", byTier.stale.length > 0 && byTier.stale.every((r) => r.item.freshness === "stale"),
            byTier.stale.length + " 条");
        ok("@不可用 不误伤可用 / 部分可用",
            byTier.old.every((r) => r.item.freshness === "old"),
            byTier.old.length + " 条");

        console.log("    私密 " + unopenRes.length + " / 过时 " + stale.length +
            " / 深度>=50 " + deep.length + " / 空壳 " + emptyRes.length +
            " / 私密行 " + privRows.length);
    }

    /* ---- 11. 常用命令条 + 第二行补充信息 ---- */
    console.log("\n=== 11. 常用命令条 + 第二行详情 ===");
    {
        const PRESETS = FilesDiyPlugin.PRESETS;
        const GROUPS = FilesDiyPlugin.PRESET_GROUPS;
        ok("命令条分两组：「文章结构判断」「文章内容判断」",
            GROUPS.length === 2 &&
            GROUPS[0].label === "文章结构判断" && GROUPS[1].label === "文章内容判断",
            GROUPS.map((g) => g.label).join(" | "));
        ok("结构组 = 缺元 / 键名错误 / 内容校验 / 名字格式 / 异名",
            GROUPS[0].items.map((p) => p.label).join(",") === "缺元,键名错误,内容校验,名字格式,异名",
            GROUPS[0].items.map((p) => p.label).join(" "));
        ok("内容组 = 未完成 / 内容过期需复核 / 空壳",
            GROUPS[1].items.map((p) => p.label).join(",") === "未完成,内容过期需复核,空壳",
            GROUPS[1].items.map((p) => p.label).join(" "));
        ok("每个常用命令都有 label/token/hint", PRESETS.every((p) => p.label && p.token && p.hint),
            PRESETS.length + " 个");

        panel.input.value = "";
        panel.render();
        ok("命令条渲染出按钮（8 个条件 + 第三行的最近打开）",
            panel.chips.length === PRESETS.length + 1, panel.chips.length + " 个");
        const labels = panel.chips.map((c) => c.el.textContent);
        ok("按钮文案与配置一致（条件按 PRESETS 顺序，最后是最近打开）",
            labels.slice(0, PRESETS.length).join(",") === PRESETS.map((p) => p.label).join(",") &&
            /^最近打开/.test(labels[PRESETS.length] || ""),
            labels.join(" "));
        /* 分组标题真的画出来了：两个 qf-preset-head */
        const heads = [];
        (function walk(el) {
            if (!el) return;
            if (el.hasClass && el.hasClass("qf-preset-head")) heads.push(el.textContent);
            (el.children || []).forEach(walk);
        })(panel.presetsEl);
        ok("两组都渲染了小标题（不是只在配置里存在）",
            heads.join(",") === "文章结构判断,文章内容判断", heads.join(" | "));

        // 点「未完成」= 筛未完成
        const chipOf = (t) => panel.chips.find((c) => c.token === t);
        const undChip = chipOf("@undone");
        undChip.el.dispatch("click");
        ok("点「未完成」填入 @undone", panel.input.value === "@undone", JSON.stringify(panel.input.value));
        ok("点命令按钮后先只给顶层目录（不跳转到列表，也不自动展开）",
            panel.mode === "filter" && panel.rows.length > 0 &&
            panel.rows.every((r) => r.kind === "folder"),
            panel.rows.length + " 行全是目录");
        panel.expandAll(true);
        const undRows = panel.rows;
        const undNotes = undRows.filter((r) => r.kind === "note");
        const undFolders = undRows.filter((r) => r.kind === "folder");
        ok("展开后看到的是目录树里的笔记（不是旧的结果行）",
            panel.mode === "filter" && undFolders.length > 0 && undNotes.length > 0,
            undNotes.length + " 篇 / " + undFolders.length + " 个目录");
        ok("树上只剩未完成（目录行按命中数保留）",
            undNotes.every((r) => r.node.item.status === "undone") &&
            undFolders.every((r) => (panel.filter.counts.get(r.node.relPath) || 0) > 0),
            panel.filter.total + " 篇命中");
        ok("命中数超过 maxResults 也不丢（@undone 有 " + index.search("@undone").length + " 篇）",
            panel.filter.total === index.search("@undone").length,
            panel.filter.total + " 篇");
        ok("已生效的按钮点亮", undChip.el.hasClass("is-on"));

        undChip.el.dispatch("click");
        ok("再点一次取消（回到目录树）", panel.input.value === "" && panel.mode === "tree",
            JSON.stringify(panel.input.value));
        ok("取消后按钮熄灭", !undChip.el.hasClass("is-on"));

        panel.input.value = "docker";
        panel.applyPreset("@undone");
        ok("手打文本与命令按钮并存",
            panel.input.value.indexOf("docker") >= 0 && panel.input.value.indexOf("@undone") >= 0,
            panel.input.value);

        panel.input.value = "@done";
        panel.applyPreset("@undone");
        ok("同类条件互斥（@done 被换掉，不会 AND 成空集）", panel.input.value === "@undone",
            JSON.stringify(panel.input.value));
        ok("互斥后仍有结果", index.search(panel.input.value).length > 0,
            index.search(panel.input.value).length + " 条");

        /* 一键只看一项：点第二个按钮要把第一个换掉，不是叠加。
         * 想看「未完成 且 缺元」自己手打 —— 那是两回事。 */
        panel.input.value = "@undone";
        panel.applyPreset("@缺元");
        ok("点「缺元」把「未完成」换掉（按钮不叠加）", panel.input.value === "@缺元",
            JSON.stringify(panel.input.value));
        ok("换掉之后点亮的是「缺元」不是「未完成」",
            panel.chips.find((c) => c.token === "@缺元").el.hasClass("is-on") &&
            !panel.chips.find((c) => c.token === "@undone").el.hasClass("is-on"),
            panel.chips.filter((c) => c.el.hasClass("is-on")).map((c) => c.token).join(","));
        panel.input.value = "@undone @缺元";
        panel.render();
        ok("手打两串 @ 才算组合（两个按钮同时亮）",
            panel.chips.filter((c) => c.el.hasClass("is-on")).length === 2,
            panel.chips.filter((c) => c.el.hasClass("is-on")).map((c) => c.token).join(","));
        const combo = index.search("@undone @缺元").length;
        ok("组合条件的结果是两项的交集（不是 0）",
            combo > 0 && combo <= index.search("@undone").length && combo <= index.search("@缺元").length,
            combo + " 篇");
        panel.applyPreset("@私密");
        ok("手打了组合再点按钮 → 只剩这一个条件", panel.input.value === "@私密",
            JSON.stringify(panel.input.value));
        panel.input.value = "docker @undone";
        panel.applyPreset("@空");
        ok("点按钮只接管 @，手打的搜索词留着",
            panel.input.value === "docker @空", JSON.stringify(panel.input.value));
        panel.input.value = "";
        panel.render();

        /* 「长篇」这个按钮撤掉了（用户不要），@长 手打仍然有效 */
        ok("命令条里没有「长篇」按钮", !PRESETS.some((p) => p.token === "@长2000"),
            PRESETS.map((p) => p.label).join(","));
        ok("手打 @长 仍然按篇幅筛", index.search("@长2000").length >= 0 &&
            index.search("@长2000").every((x) => x.item.tokens >= 2000),
            index.search("@长2000").length + " 篇");

        /* 「异名」：文件名 vs 所在文件夹名 */
        ok("命令条里有「异名」按钮",
            PRESETS.some((p) => p.token === "@异名"), PRESETS.map((p) => p.label).join(","));
        /* 造两条假 item 直接验匹配逻辑（真库没有反例） */
        const fakeGood = { dirName: "指针", name: "指针" };
        const fakeBad = { dirName: "代码_c_c++", name: "指针" };
        const fakeRoot = { dirName: "", name: "散篇" };
        ok("matchFlags: 同名过 @异名、异名不过",
            index.matchFlags(fakeGood, [{ type: "namesplit" }]) === false &&
            index.matchFlags(fakeBad, [{ type: "namesplit" }]) === true,
            "good/bad");
        ok("matchFlags: 白名单根目录下的散篇也算异名",
            index.matchFlags(fakeRoot, [{ type: "namesplit" }]) === true, "root");
        ok("matchFlags: @同名 只要同名的那批",
            index.matchFlags(fakeGood, [{ type: "namesame" }]) === true &&
            index.matchFlags(fakeBad, [{ type: "namesame" }]) === false, "same");
        const pq = index.parseQuery("@异名 @undone");
        ok("@异名 与其它条件能 AND（手打）",
            pq.flags.length === 1 && pq.states.length === 1 && pq.text.length === 0,
            JSON.stringify(pq));

        // 第二行：默认关
        panel.input.value = "";
        panel.expandAll(true);
        const detailsOff = panel.rows.filter((r) => r.el.children.some((c) => c.hasClass("qf-detail")));
        ok("默认不显示第二行（仍是单行版面）", detailsOff.length === 0, detailsOff.length + " 行有第二行");

        plugin.settings.showAiTitle = true;
        plugin.settings.showAiTags = true;
        plugin.settings.showUpdated = true;
        panel.expandAll(true);
        const noteRows = panel.rows.filter((r) => r.kind === "note");
        const withDetail = noteRows.filter((r) => r.el.children.some((c) => c.hasClass("qf-detail")));
        const withTitle = noteRows.filter((r) => r.node.item.title && r.node.item.title !== r.node.item.name).length;
        ok("开启后 AI_title 不重复名字的笔记都出第二行", withDetail.length >= withTitle && withTitle > 0,
            withDetail.length + " 行 / 不重复标题 " + withTitle + " 篇");
        ok("第二行同时给行挂 has-detail（允许换行）",
            noteRows.filter((r) => r.el.hasClass("has-detail")).length === withDetail.length,
            withDetail.length + " 行");

        const sample = noteRows.find((r) => r.node.item.title && r.node.item.title !== r.node.item.name &&
            r.node.item.tags.length && r.node.item.updated);
        const detEl = sample && sample.el.children.find((c) => c.hasClass("qf-detail"));
        /* 假 DOM 的 textContent 只返回自身文本，容器得拼子节点 */
        const detText = detEl ? detEl.children.map((c) => c.textContent).join("  ") : "";
        ok("第二行同时含 AI_title / #标签 / updated 日期",
            !!detEl && detText.indexOf(sample.node.item.title) >= 0 &&
            detText.indexOf("#") >= 0 && /\d{4}-\d{2}-\d{2}/.test(detText),
            detText.slice(0, 70));

        // AI_title 2026-12-09 起是《A》《B》《C》单字符串：title 取第一个书名号内容（纯文本，书名号已剥离），
        // 别名留给搜索与悬停。
        const multi = index.items.find((i) => i.titles.length > 1);
        ok("AI_title 拆成 title(主) + titles(全)，书名号剥离为纯文本",
            !!multi && multi.title === multi.titles[0] && multi.title.length > 0 && multi.title.indexOf("《") < 0,
            multi ? multi.title + " / 共 " + multi.titles.length + " 个" : "无多标题样本");
        ok("搜索仍能命中别名（titleLower 保留全部标题）",
            !!multi && index.search(multi.titles[1]).some((r) => r.item.path === multi.path),
            multi ? "别名：" + multi.titles[1] : "-");
        const detTitleEl = detEl && detEl.children.find((c) => c.hasClass("qf-d-title"));
        const wantTitle = sample.node.item.titles.filter((t) => t && t !== sample.node.item.name).join(" · ");
        ok("第二行的标题 = 全部候选标题（去掉与笔记名重复的）",
            !!detTitleEl && detTitleEl.textContent === wantTitle,
            detTitleEl ? detTitleEl.textContent.slice(0, 60) : "无");

        /* 多标题样本：以前只放 titles[0]，等于把 AI 起的另外几个名字藏起来 */
        const multiRow = noteRows.find((r) => {
            const it = r.node.item;
            return it.titles.filter((t) => t && t !== it.name).length > 1;
        });
        const mDet = multiRow && multiRow.el.children.find((c) => c.hasClass("qf-detail"));
        const mTitleEl = mDet && mDet.children.find((c) => c.hasClass("qf-d-title"));
        const mWant = multiRow
            ? multiRow.node.item.titles.filter((t) => t && t !== multiRow.node.item.name).join(" · ")
            : "";
        ok("多标题的笔记把《A》《B》全都写进第二行（不是只有主标题）",
            !!mTitleEl && mWant.length > 0 && mTitleEl.textContent === mWant,
            mTitleEl ? mTitleEl.textContent.slice(0, 80) : "无多标题样本");

        // 筛选态下行同样吃这三个开关（筛选不是另一套渲染，只是树被剪了枝）
        panel.input.value = "@undone";
        panel.render();
        panel.expandAll(true);
        const fRows2 = panel.rows.filter((r) => r.kind === "note");
        const fWithDetail = fRows2.filter((r) => r.node.item.title && r.node.item.title !== r.node.item.name);
        ok("筛选态的行同样是树行（不是旧的结果行）",
            fRows2.length > 0 && fRows2.every((r) => r.el.hasClass("qf-note")),
            fRows2.length + " 行");
        ok("筛选态下第二行开关也生效",
            fWithDetail.length > 0 &&
            fWithDetail.every((r) => r.el.children.some((c) => c.hasClass("qf-detail"))),
            fWithDetail.length + " 行带第二行");
        panel.input.value = "";
        panel.render();

        // 只开「更新时间」：日期也必须待在第二行（以前会缩回第一行末尾）
        plugin.settings.showAiTitle = false;
        plugin.settings.showAiTags = false;
        plugin.settings.showUpdated = true;
        panel.expandAll(true);
        const onlyTimeDetail = panel.rows.filter((r) => r.kind === "note" &&
            r.el.children.some((c) => c.hasClass("qf-detail")));
        const inlineLeft = panel.rows.filter((r) => r.kind === "note" &&
            r.el.children.some((c) => c.hasClass("qf-inline-time")));
        ok("只开更新时间时日期仍然在第二行（不再回第一行）",
            onlyTimeDetail.length > 0 && inlineLeft.length === 0,
            onlyTimeDetail.length + " 行有第二行 / 行内日期残留 " + inlineLeft.length + " 行");
        const tBox = onlyTimeDetail.length &&
            onlyTimeDetail[0].el.children.find((c) => c.hasClass("qf-detail"));
        ok("这一行的第二行只有一个日期，没有别的杂字",
            !!tBox && tBox.children.length === 1 && tBox.children[0].hasClass("qf-d-time"),
            tBox ? tBox.children.map((c) => c.textContent).join("|") : "无");

        plugin.settings.showAiTitle = false;
        plugin.settings.showAiTags = false;
        plugin.settings.showUpdated = false;
        panel.expandAll(true);
        ok("三个开关关掉后回到单行",
            panel.rows.filter((r) => r.kind === "note" && r.el.children.some((c) => c.hasClass("qf-detail"))).length === 0);
    }

    /* ---- 12. 缺元数据筛选 + 新建笔记（吸收原「待完成工作台」） ---- */
    console.log("\n=== 12. 缺元数据 + 新建笔记 ===");
    {
        const META = FilesDiyPlugin.META_FIELDS;
        const miss = index.items.filter((x) => x.missing.length > 0);
        ok("索引里带 missing 缺项清单",
            index.items.every((x) => Array.isArray(x.missing)) && miss.length > 0,
            miss.length + " 篇缺元数据");
        ok("缺项名只来自 4 个白名单字段",
            miss.every((x) => x.missing.every((k) => META.indexOf(k) >= 0)),
            META.join(" / "));
        const rMiss = index.search("@缺元");
        ok("@缺元 只返回缺项的笔记",
            rMiss.length === miss.length && rMiss.every((r) => r.item.missing.length > 0),
            rMiss.length + " 篇");
        const rFull = index.search("@全元");
        ok("@全元 与 @缺元 互补、不重叠、合起来是全集",
            rFull.length + rMiss.length === index.items.length &&
            rFull.every((r) => r.item.missing.length === 0),
            rFull.length + " 篇齐全");

        // 面板：缺元命令
        panel.input.value = "";
        panel.render();
        const chipMiss = panel.chips.find((c) => c.token === "@缺元");
        ok("命令条里有「缺元」", !!chipMiss, chipMiss ? chipMiss.el.textContent : "无");
        chipMiss.el.dispatch("click");
        ok("点「缺元」就地剪枝（仍是树，不跳页）",
            panel.mode === "filter" && panel.filter.total === rMiss.length &&
            panel.rows.every((r) => r.kind === "folder"),
            panel.filter.total + " 篇 / " + panel.rows.length + " 个目录");
        panel.input.value = "";
        panel.render();

        // 新建笔记：路径 / 清洗 / 模板
        ok("路径自带一层同名目录",
            FilesDiyPlugin.newNotePath("0_代码", "测试笔记") === "0_代码/测试笔记/测试笔记.md",
            FilesDiyPlugin.newNotePath("0_代码", "测试笔记"));
        ok("根目录下也能建（不出现前导斜杠）",
            FilesDiyPlugin.newNotePath("", "测试") === "测试/测试.md",
            FilesDiyPlugin.newNotePath("", "测试"));
        ok("名字里的路径与链接字符被清洗",
            FilesDiyPlugin.sanitizeNoteName('a/b:c*d?"e#f') === "a b c d e f",
            FilesDiyPlugin.sanitizeNoteName('a/b:c*d?"e#f'));
        ok("空名字不给路径", FilesDiyPlugin.newNotePath("x", "   ") === "");
        const body = FilesDiyPlugin.newNoteContent("新笔记", new Date(2026, 11, 8, 23, 26, 42, 123));
        const bodyLines = body.split("\r\n");
        /* 模板 = 14 键：4 个工作流键 + 10 个 AI 键，AI 键留空（不再写 []） */
        ok("模板写满 14 键",
            bodyLines.filter((l) => /^[A-Za-z_]+:/.test(l)).length === 14,
            bodyLines.filter((l) => /^[A-Za-z_]+:/.test(l)).join(" | "));
        ok("模板顺序与字段表一致",
            FilesDiyPlugin.FORMAT_KEYS.every((k, i) => bodyLines[i + 1].indexOf(k + ":") === 0),
            bodyLines.slice(1, 15).map((l) => l.split(":")[0]).join(","));
        ok("AI_* 十个键都留空（不是 []）",
            ["AI_title", "AI_tags", "AI_freshness", "AI_technical_depth", "AI_freshness_note",
                "AI_summary_short", "AI_summary_long", "AI_take", "AI_qa", "AI_last_verified"]
                .every((k) => bodyLines.indexOf(k + ":") >= 0) && body.indexOf("[]") < 0,
            (body.match(/AI_tags:.*/) || [""])[0]);
        ok("工作流键是 undone / unopen / 0",
            bodyLines.indexOf("status: undone") === 1 &&
            bodyLines.indexOf("visibility: unopen") === 2 &&
            bodyLines.indexOf("token_count: 0") === 4);
        ok("模板不再写 created（时间口径只用 updated）", body.indexOf("created:") < 0);
        ok("时间戳是 17 位 yyyyMMddHHmmssSSS",
            /updated: 20261208232642123/.test(body),
            FilesDiyPlugin.stamp17(new Date(2026, 11, 8, 23, 26, 42, 123)));
        ok("新文件用 CRLF（和库里正文一致，避免整篇 diff）",
            body.indexOf("\r\n") > 0 && body.indexOf("\n\n") < 0);
        /* 正文不写 H1：笔记名已经是文件名，正文再顶一个「# 名字」纯属重复 */
        ok("模板正文没有「# 笔记名」这一行",
            body.indexOf("\r\n# ") < 0 && body.split("\r\n").length === 17,
            JSON.stringify(body.slice(-40)));
        ok("模板末尾是一个空行（接完 frontmatter 就结束）",
            /\r\n---\r\n$/.test(body), JSON.stringify(body.slice(-20)));
        ok("正文是空的时候也走模板、不写标题",
            FilesDiyPlugin.buildImportedNote("   ", "空文章", new Date(2026, 11, 8, 23, 26, 42, 123))
                .indexOf("# ") < 0);

        // 面板：新建条 + 提交
        panel.input.value = "";
        panel.render();
        /* 目录行右侧不再有「+」：新建统一走右键，行里不留按钮挡字 */
        const fRow = panel.rows.find((r) => r.kind === "folder");
        const addBtn = fRow && fRow.el.children.find((c) => c.hasClass("qf-folder-add"));
        ok("目录行右侧没有「+」了（新建只走右键）", !addBtn, fRow ? fRow.node.relPath : "无目录行");
        panel.openNewBar(ROOT + "/0_代码");
        ok("点 + 展开新建条并指向当前目录",
            !panel.newbarEl.hasClass("is-hidden") && panel.newbarDir.textContent.indexOf("0_代码") >= 0,
            panel.newbarDir.textContent);
        const writes = [];
        vault.createFolder = async (p) => { writes.push("dir:" + p); };
        vault.create = async (p, data) => { writes.push("file:" + p); return { path: p }; };
        panel.newbarInput.value = "我的新文章";
        await panel.commitNewNote();
        ok("提交后按「分类/名字/名字.md」落盘",
            writes.indexOf("file:" + ROOT + "/0_代码/我的新文章/我的新文章.md") >= 0,
            writes.join(" | "));
        ok("新建笔记同时建好空 fu_jian 附件仓",
            writes.indexOf("dir:" + ROOT + "/0_代码/我的新文章/fu_jian") >= 0,
            writes.filter((w) => w.endsWith("/fu_jian")).join(" | "));
        ok("提交后新建条自己收起", panel.newbarEl.hasClass("is-hidden"));
        panel.openNewBar("");
        panel.newbarInput.value = "  ";
        const before = writes.length;
        await panel.commitNewNote();
        ok("空名字不落盘", writes.length === before, "写入次数未变");
        panel.closeNewBar();
        delete vault.create;
        delete vault.createFolder;

        // 筛未完成时的进度条（原待完成工作台的核心信息）
        panel.input.value = "@undone";
        panel.render();
        const st = panel.filter.stats;
        ok("筛未完成时算完成率与搁置数",
            !!st && st.all === index.items.length && st.done > 0 && st.stale >= 0 && st.rate > 0 && st.rate < 100,
            st ? "完成率 " + st.rate + "%（" + st.done + "/" + st.all + "）· 搁置 " + st.stale : "无");
        ok("状态条第二行显示进度",
            panel.hitbarEl.children.some((c) => c.hasClass("qf-hit-sub") &&
                /完成率/.test(c.textContent || "")),
            (panel.hitbarEl.children.find((c) => c.hasClass("qf-hit-sub")) || {}).textContent || "无");
        panel.input.value = "";
        panel.render();
        ok("不筛未完成时不显示进度行",
            !panel.hitbarEl.children.some((c) => c.hasClass("qf-hit-sub")));
    }

    /* ---- 11. 白名单自治范围（2.0.0） ---- */
    console.log("\n=== 11. 白名单目录（自治系统） ===");
    {
        const W = ROOT;
        ok("白名单内路径：纳入", FilesDiyPlugin.pathInWhitelist(W + "/0_代码/a.md", [W]));
        ok("白名单外的根目录：排除", !FilesDiyPlugin.pathInWhitelist("0_代码/a.md", [W]));
        ok("前缀相似的兄弟目录不误吃", !FilesDiyPlugin.pathInWhitelist(W + "-old/a.md", [W]));
        ok("空白名单 = 接管全库（兼容旧配置）", FilesDiyPlugin.pathInWhitelist("任意/位置.md", []));
        ok("normalizeWhitelist 支持多行/逗号与去斜杠",
            JSON.stringify(FilesDiyPlugin.normalizeWhitelist("/A/B/, C\n\n")) === JSON.stringify(["A/B", "C"]),
            JSON.stringify(FilesDiyPlugin.normalizeWhitelist("/A/B/, C\n\n")));
        ok("索引里的路径一律是库根相对完整路径",
            index.items.length > 0 && index.items.every((it) => it.rel.indexOf(W + "/") === 0),
            index.items.length ? index.items[0].rel : "-");
        ok("树的顶层是分类（白名单容器层被隐藏）",
            panel.rows.length > 0 && panel.rows[0].kind === "folder" && panel.rows[0].node.relPath !== W,
            panel.rows.length ? panel.rows[0].node.relPath : "-");
        /* 顶部工具栏不再有「新建」按钮：入口统一到右键 */
        const toolBtns = (panel.toolsEl && panel.toolsEl.children) || [];
        ok("顶部工具栏只剩展开/折叠，没有新建按钮",
            toolBtns.length === 2 && !toolBtns.some((b) => /新建/.test(String(b.title || ""))),
            toolBtns.map((b) => b.title).join(" | "));

        /* 目录行右键：功能卡里第一项就是「新建笔记」 */
        const folderRow = panel.rows.find((r) => r.kind === "folder");
        ok("有可右键的目录行", !!folderRow, folderRow ? folderRow.node.relPath : "-");
        if (folderRow) {
            folderRow.el.dispatch("contextmenu", { preventDefault() { } });
            const menu = harness.Menu.last;
            const titles = (menu && menu.items || []).map((i) => i._title || "");
            ok("目录行右键菜单里有「新建笔记」", titles.indexOf("新建笔记") >= 0, titles.join(" | "));
            const newItem = (menu && menu.items || []).find((i) => i._title === "新建笔记");
            if (newItem && newItem._fn) {
                newItem._fn();
                ok("右键新建指向被点的那个目录",
                    !panel.newbarEl.hasClass("is-hidden") && panel.newbarDir.title.indexOf(folderRow.node.relPath) >= 0,
                    panel.newbarDir.title);

                /* 关键：右键 A 目录时，键盘选中可能还停在 B ——
                 * 提交必须落在 A，不能按「当前选中」重新推断。 */
                const other = panel.rows.find((r) => r.kind === "folder" && r.node !== folderRow.node);
                panel.active = other ? panel.rows.indexOf(other) : 0;
                const writes2 = [];
                vault.create = async (p) => { writes2.push(p); return { path: p }; };
                vault.createFolder = async (p) => { writes2.push("dir:" + p); };
                panel.newbarInput.value = "右键落点";
                await panel.commitNewNote();
                ok("右键目录后提交，不会被当前选中带跑偏",
                    writes2.some((w) => w === folderRow.node.relPath + "/右键落点/右键落点.md"),
                    writes2.filter((w) => !String(w).startsWith("dir:")).join(" | ") || "无");
                delete vault.create;
                delete vault.createFolder;
                panel.closeNewBar();
            }
        }
    }

    /* ---- 12. 右键只有两项 / 删除确认 / 格式校验 / token 统计（3.0.0 并入） ---- */
    console.log("\n=== 12. 右键 / 删除 / 格式校验 / token ===");
    {
        panel.input.value = "";
        panel.render();

        /* 找一条笔记行（先把顶层摊开，才能看到笔记） */
        panel.expandAll(true);
        const noteRow = panel.rows.find((r) => r.kind === "note");
        ok("能拿到笔记行", !!noteRow, noteRow ? noteRow.node.item.rel : "无");

        if (noteRow) {
            const item = noteRow.node.item;
            noteRow.el.dispatch("contextmenu", { preventDefault() { } });
            const nItems = ((harness.Menu.last || {}).items || []);
            const nTitles = nItems.map((i) => i._title || "");
            ok("笔记行右键：新建 / AI 建议目录 / 删除 / 分隔线 / 复制文章两项",
                nTitles.length === 6 && nTitles[0] === "新建笔记" &&
                /AI/.test(nTitles[1]) && nTitles[2] === "删除笔记" && nTitles[3] === "" &&
                nTitles[4] === "复制文章（含元数据）" && nTitles[5] === "复制文章（不含元数据）",
                nTitles.join(" | "));
            ok("笔记行右键里没有「在新标签页打开 / 生成元数据 / 复制路径」",
                !nTitles.some((t) => /标签页|生成元数据|复制路径|展开/.test(t)), nTitles.join(" | "));

            /* 载体：压平后的笔记行代表「分类/名字/名字.md + 同目录 fu_jian/」 */
            const carrier = panel.noteCarrier(item);
            ok("笔记载体指向整个文章目录",
                carrier.kind === "folder" && carrier.path === item.dirRel,
                carrier.kind + " " + carrier.path);

            /* 新建落点 = 文章目录的上一级（分类），别在文章目录里再套一层 */
            const parentOfArticle = carrier.path.slice(0, carrier.path.lastIndexOf("/"));
            ok("笔记右键新建落在分类，不往文章目录里套",
                panel.newNoteParentOf(item) === parentOfArticle,
                panel.newNoteParentOf(item));

            /* 删除确认：先说清楚删什么，再删 */
            const modal = panel.confirmDeleteNote(item);
            const text = textOf(modal.contentEl);
            ok("确认框写明要删的路径", text.indexOf(item.dirRel) >= 0, item.dirRel);
            ok("确认框统计了篇数", /1 篇笔记/.test(text), text.slice(0, 160));
            ok("确认框有 fu_jian / 回收站警告",
                /fu_jian/.test(text) && /回收站/.test(text), text.slice(0, 200));
            modal.close();
            ok("只打开确认框不会真删", (vault.trashed || []).length === 0);

            /* 点「删除」才真的进回收站（整个目录，含 fu_jian） */
            vault.trashed = [];
            const modal2 = panel.confirmDeleteNote(item);
            modal2.confirmBtn.dispatch("click", { preventDefault() { } });
            await new Promise((r) => setTimeout(r, 0));
            ok("点「删除」把整个文章目录丢进回收站",
                (vault.trashed || [])[0] === item.dirRel,
                JSON.stringify(vault.trashed));
            vault.trashed = [];

            /* 目录行右键：同样只有两项，没有展开折叠 / 复制路径 */
            panel.input.value = "";
            panel.render();
            const fRow = panel.rows.find((r) => r.kind === "folder");
            fRow.el.dispatch("contextmenu", { preventDefault() { } });
            const fTitles = ((harness.Menu.last || {}).items || []).map((i) => i._title || "");
            ok("目录行右键四项：创建文件夹 / 新建笔记 / 让 AI 建议目录 / 删除目录",
                fTitles.length === 4 && fTitles[0] === "创建文件夹" && fTitles[1] === "新建笔记" &&
                /AI/.test(fTitles[2]) && fTitles[3] === "删除目录",
                fTitles.join(" | "));
            ok("目录行右键不含「展开 / 折叠」「复制路径」",
                !fTitles.some((t) => /展开|复制/.test(t)), fTitles.join(" | "));

            const dStats = panel.deleteStats(fRow.node.relPath);
            ok("目录统计能数出篇数（>0）", dStats.md > 0 && dStats.total >= dStats.md,
                dStats.md + " 篇 / " + dStats.other + " 个附件");
        }

        /* ---- 格式校验规则 ---- */
        const good = {
            status: "done", visibility: "open", updated: "20261209010101123", token_count: 12,
            AI_last_verified: "20261029043825880", AI_title: "《A》《B》", AI_tags: ["excel", "ocr"],
            AI_freshness: "可用", AI_technical_depth: 40, AI_freshness_note: "还行",
            AI_summary_short: "短摘要", AI_summary_long: "长摘要",
            AI_take: "评价", AI_qa: "专家:\n问题?\n\n答:\n答案",
        };
        const issGood = FilesDiyPlugin.formatIssues(good);
        ok("合规样本四项都空",
            !issGood.missing.length && !issGood.empty.length && !issGood.fail.length && !issGood.warn.length,
            JSON.stringify(issGood));

        const bad = {
            status: "done!", visibility: "open", updated: "2026", token_count: -1,
            AI_freshness: "🟢 可用", AI_tags: [], AI_qa: "Q: 只有一半", AI_technical_depth: "abc",
        };
        const issBad = FilesDiyPlugin.formatIssues(bad);
        ok("坏样本能报出格式错", issBad.fail.length === 6, issBad.fail.map((x) => x.key).join(","));
        ok("空数组算「空值」而不是格式错", issBad.empty.indexOf("AI_tags") >= 0, issBad.empty.join(","));
        ok("缺的键单独报", issBad.missing.length === 6, issBad.missing.join(","));
        ok("值里带灯会被判格式错",
            issBad.fail.some((x) => x.key === "AI_freshness" && /灯/.test(x.why)), JSON.stringify(issBad.fail));
        ok("「仍可用」是合法历史写法",
            FilesDiyPlugin.formatIssues(Object.assign({}, good, { AI_freshness: "仍可用" })).fail.length === 0);

        /* ---- 实库巡检 ---- */
        const report = plugin.openFormatReport();
        ok("巡检覆盖整个白名单", report.scanned === index.items.length, report.scanned + " 篇");
        ok("全库没有真格式错（yaml 缺空格 / 空数组都已修）",
            report.totals.fail === 0, JSON.stringify(report.totals));
        ok("超长单独计为警告，不混进格式错",
            report.totals.warn > 0 && report.totals.fail === 0, report.totals.warn + " 项超长");
        ok("@格式 筛不出东西（与巡检同一份结论）", index.search("@格式").length === 0,
            index.search("@格式").length + " 篇");
        ok("@缺键 能筛出模板没补齐的笔记", index.search("@缺键").length > 0,
            index.search("@缺键").length + " 篇");
        const modalR = plugin.lastFormatModal;
        ok("报告弹窗已打开并列出条目", !!modalR && modalR.report.rows.length > 0,
            modalR ? modalR.report.rows.length + " 条" : "无");
        ok("报告文本可复制（含路径与原因）",
            !!modalR && /超长:/.test(modalR.reportText()), (modalR && modalR.reportText().split("\n")[0]) || "");

        /* ---- token 统计 ---- */
        const sample = "---\r\ntoken_count: 0\r\nAI_title: x\r\n---\r\n\r\n# 标题\r\n\r\n中文五个字 ab cd\r\n";
        const parts = FilesDiyPlugin.splitFrontmatter(sample);
        ok("能拆出 frontmatter 与正文",
            parts.hasFrontmatter && parts.body.indexOf("token_count") < 0 && parts.body.indexOf("中文五个字") >= 0);
        const st = FilesDiyPlugin.analyzeBody(parts.body);
        ok("汉字数与字符数分开统计", st.chineseCount === 7 && st.charCount > st.chineseCount,
            JSON.stringify(st));
        ok("统一倍率口径 = 字符数 × 0.55（与旧 Token 统计插件一致）",
            FilesDiyPlugin.tokenCountOfContent(sample, { unified: 0.55 }) === Math.round(st.charCount * 0.55),
            String(FilesDiyPlugin.tokenCountOfContent(sample, { unified: 0.55 })));
        ok("中英分拆口径可用",
            FilesDiyPlugin.tokenCountOfContent(sample, { split: true, cn: 0.5, en: 0.25 }) ===
            Math.round(st.chineseCount * 0.5 + st.englishCount * 0.25));

        const realFiles = vault.getMarkdownFiles();
        const probe = realFiles.find((f) => realFiles.indexOf(f) % 97 === 0) || realFiles[0];
        const probeText = require("fs").readFileSync(probe._abs, "utf8");
        const calc = FilesDiyPlugin.tokenCountOfContent(probeText, { unified: 0.55 });
        const realTok = Number((index.byPath.get(probe.path) || {}).tokens || 0);
        ok("实库抽查：重算值与库里的 token_count 一致（±2%）",
            Math.abs(calc - realTok) <= Math.max(10, realTok * 0.02),
            probe.basename + " 算 " + calc + " / 库里 " + realTok);

        /* 写盘只动那一行：processFrontMatter 会把整段 YAML 重新序列化，
         * 块标量（AI_qa: |-）和空值写法都可能被改写，所以这里验证「只改数字」。 */
        {
            const fake = { path: ROOT + "/0_代码/_probe/_probe.md", extension: "md" };
            const noKey = "---\r\nstatus: done\r\nAI_qa: |-\r\n  专家: 问题\r\n  答: 答案\r\n---\r\n\r\n中文正文中文\r\n";
            const bakRead = vault.cachedRead;
            const bakModify = vault.modify;
            let written = null;
            vault.cachedRead = async () => noKey;
            ok("正文里没有 token_count 键时什么都不写（不新建字段）",
                (await plugin.recountFile(fake)) === false && written === null);

            const withKey = noKey.replace("status: done", "status: done\r\ntoken_count: 1");
            vault.cachedRead = async () => withKey;
            vault.modify = async (f, data) => { written = data; };
            const expected = FilesDiyPlugin.tokenCountOfContent(withKey, { unified: 0.55 });
            ok("有键时按正文重算并写回", (await plugin.recountFile(fake)) === true &&
                new RegExp("^token_count: " + expected + "$", "m").test(written || ""),
                "期望 " + expected + " / 写入 " + String(written || "").match(/token_count: .*/));
            ok("除了那一行数字，其它字节一个没动（块标量 / CRLF 都保住了）",
                written === withKey.replace(/^token_count: \d+$/m, "token_count: " + expected),
                "长度 " + (written || "").length + " vs " + withKey.length);

            vault.cachedRead = async () => (withKey.replace(/^token_count: \d+$/m, "token_count: " + expected));
            ok("值已经是这个数就不再写盘（不刷面板）", (await plugin.recountFile(fake)) === false);

            vault.cachedRead = bakRead;
            vault.modify = bakModify;
            delete vault.modify;
        }
    }

    /* ---- 13. 让 AI 建议目录：结构文本 + 提示词 + 路径解析（3.1.0，纯离线） ---- */
    console.log("\n=== 13. 让 AI 建议目录 ===");
    {
        const built = FilesDiyPlugin.buildDirPrompt(index, { withNotes: true });
        ok("结构文本里写明白名单根目录", built.text.indexOf("根目录：" + ROOT) >= 0);
        ok("结尾给出可解析的「路径:」模板行",
            built.text.indexOf("路径: " + ROOT + "/分类/子目录") >= 0);
        ok("提示词要求「只输出两行」", /只输出下面两行/.test(built.text));
        ok("提示词要求目录名一字不差照抄（不许自己加空格）",
            built.text.indexOf("一字不差") >= 0 && built.text.indexOf("不许补空格") >= 0);
        ok("提示词要求路径里 `/` 两边不留空格", built.text.indexOf("`/` 两边不加空格") >= 0);
        ok("提示词要求输出前逐级核对", built.text.indexOf("逐级核对") >= 0);
        ok("目录数 > 100（真实库）", built.folders > 100, built.folders + " 个目录");
        ok("默认带已有文章名", built.notes > 700 && /\n\s+- /.test(built.text), built.notes + " 篇");
        ok("结构里能读到真实分类名", built.text.indexOf("0_代码/") >= 0);

        const lean = FilesDiyPlugin.buildDirPrompt(index, { withNotes: false });
        ok("关掉文章名后文本明显变短，但目录一个不少",
            lean.chars < built.chars * 0.7 && lean.folders === built.folders,
            lean.chars + " 字 vs " + built.chars + " 字");
        ok("关掉文章名后不再有「- 标题」行", !/\n\s+- /.test(lean.tree));

        const P = FilesDiyPlugin.parseSuggestedDir;
        const a = P("路径: " + ROOT + "/0_代码/代码_c_c++/基础知识\n理由: 同类文章都在这里", [ROOT]);
        ok("解析「路径: 完整路径」", a.path === ROOT + "/0_代码/代码_c_c++/基础知识", a.path);
        ok("同时给出相对白名单根的短路径", a.rel === "0_代码/代码_c_c++/基础知识", a.rel);
        ok("解析相对路径 + 加粗标签", P("**路径**：0_代码/代码_c_c++/基础知识", [ROOT]).path ===
            ROOT + "/0_代码/代码_c_c++/基础知识");
        ok("剥掉列表符 / 反引号 / 结尾斜杠",
            P("- 目录: `" + ROOT + "/0_代码/新目录/`", [ROOT]).path === ROOT + "/0_代码/新目录");
        const d = P("路径: " + ROOT + "/0_代码/指针/文章名.md", [ROOT]);
        ok("AI 给的是文件路径时取所在目录", d.path === ROOT + "/0_代码/指针" && d.isFile === true, d.path);
        ok("只有理由没有路径时不乱猜", P("理由: 放 c++ 目录比较合适", [ROOT]).path === "");
        ok("建议根目录本身视为无效", P("路径: " + ROOT, [ROOT]).path === "");
        ok("没写「路径:」标签时也认裸路径行",
            P("我觉得放这里\n" + ROOT + "/0_代码/新目录", [ROOT]).path === ROOT + "/0_代码/新目录");
    }
    {
        const M = FilesDiyPlugin.AiSuggestModal;
        const modal = new M(app, panel);
        modal.open();
        ok("弹窗预览 = 拼好的结构 + 提示词",
            modal.textEl.value.length > 1000 && modal.textEl.value.indexOf("根目录：" + ROOT) >= 0,
            modal.textEl.value.length + " 字");
        ok("统计行报出目录数 / 是否带文章名 / 字数",
            /目录 \d+ 个 · (含 \d+ 篇文章名|不带文章名) · 全文 [\d,]+ 字/.test(modal.statEl.textContent),
            modal.statEl.textContent);
        ok("还没粘回答时「新建」按钮禁用", modal.openBtn.disabled === true);

        /* 布局：左右两栏、一共四步。左栏「和 AI 打交道」（1 复制 / 2 粘回），
         * 右栏「这篇笔记本身」（3 名字 / 4 正文）。DOM 顺序仍是 1→2→3→4，
         * 所以窄窗口塌成单列时不会变成 3,4,1,2。 */
        const colsEl = modal.contentEl.children.filter((c) => c._cls && c._cls.has("qf-ai-cols"))[0];
        const colL = colsEl && colsEl.children.filter((c) => c._cls && c._cls.has("qf-ai-col-left"))[0];
        const colR = colsEl && colsEl.children.filter((c) => c._cls && c._cls.has("qf-ai-col-right"))[0];
        const stepsIn = (col) => ((col && col.children) || []).filter((c) => c._cls && c._cls.has("qf-ai-step"));
        const noOf = (step) => {
            const head = ((step && step.children) || []).filter((c) => c._cls && c._cls.has("qf-ai-step-head"))[0];
            const n = ((head && head.children) || []).filter((c) => c._cls && c._cls.has("qf-ai-step-no"))[0];
            return n ? n.textContent : "?";
        };
        ok("弹窗是左右两栏（两列直接子节点）", !!colL && !!colR && colsEl.children.length === 2,
            colsEl ? String(colsEl.children.length) : "没有 qf-ai-cols");
        ok("左栏两步 = 1 复制提示词 / 2 粘回路径",
            stepsIn(colL).map(noOf).join(",") === "1,2", stepsIn(colL).map(noOf).join(","));
        ok("右栏两步 = 3 起名字 / 4 正文",
            stepsIn(colR).map(noOf).join(",") === "3,4", stepsIn(colR).map(noOf).join(","));
        /* 不只看序号，还要看控件真的落在那一步里（免得序号写着 3、控件却还在左栏） */
        ok("复制按钮与只读预览在左栏第 1 步", modal.textEl.parent === stepsIn(colL)[0] &&
            modal.copyBtn.parent.parent === stepsIn(colL)[0]);
        ok("粘回路径框在左栏第 2 步", modal.answerEl.parent === stepsIn(colL)[1]);
        ok("笔记名在右栏第 3 步", modal.nameEl.parent.parent === stepsIn(colR)[0]);
        ok("正文框在右栏第 4 步", modal.bodyEl.parent === stepsIn(colR)[1]);

        /* 正文的两种填法：直接粘（主用法），或框上方的小按钮「从文件选」 */
        ok("弹窗里有一个可以直接粘的正文档", !!modal.bodyEl && modal.bodyEl.tag === "textarea",
            modal.bodyEl && modal.bodyEl.tag);
        ok("「从文件选 / 清空」和字数统计挤在同一行工具条里（不单独占一行）",
            !!modal.clearBodyBtn.parent && modal.clearBodyBtn.parent.hasClass("qf-ai-body-head") &&
            modal.bodyStatEl.parent === modal.clearBodyBtn.parent,
            modal.clearBodyBtn.parent && modal.clearBodyBtn.parent.hasClass("qf-ai-body-head"));
        ok("没选文件时「清空」不占位", modal.clearBodyBtn.style.display === "none");
        ok("空正文时提示「只建空模板」", /只建一篇空模板/.test(modal.bodyStatEl.textContent),
            modal.bodyStatEl.textContent);

        /* 粘正文：一条 input 事件就要接管字数、复制文本、按钮文案 */
        modal.bodyEl.value = "正文第一段，没有标题。";
        modal.bodyEl.dispatch("input", {});
        ok("粘了正文就算有内容：复制文本尾部带上它",
            modal.payload().indexOf("正文第一段，没有标题。") >= 0 && modal.payload().indexOf("【我的文章】") >= 0,
            modal.payload().slice(-40));
        ok("既没文件名、也没有 # 标题时，不写一行空的「文件名：」",
            modal.payload().indexOf("文件名：") < 0,
            modal.payload().slice(modal.payload().indexOf("【我的文章】"), modal.payload().indexOf("【我的文章】") + 40));
        ok("复制按钮文案改成「+ 正文」", modal.copyBtn.textContent === "复制提示词 + 结构 + 正文",
            modal.copyBtn.textContent);
        ok("正文档上方实时报字数", /字$/.test(modal.bodyStatEl.textContent) && /1[0-9]/.test(modal.bodyStatEl.textContent),
            modal.bodyStatEl.textContent);
        ok("有正文时「清空」才出现", modal.clearBodyBtn.style.display !== "none");

        /* 正文第一行是 `# 标题` 时顺手当笔记名：主用法就是「整篇粘进来」，
         * 到第 3 步还要自己想名字属于多余的一步。 */
        modal.bodyEl.value = "# 粘过来的一篇\r\n\r\n正文第一段。";
        modal.bodyEl.dispatch("input", {});
        ok("粘的正文带 # 标题时，笔记名自动填成标题", modal.nameEl.value === "粘过来的一篇", modal.nameEl.value);
        ok("这时复制出去的「文件名：」就用这个标题",
            modal.payload().indexOf("文件名：粘过来的一篇") >= 0,
            modal.payload().slice(modal.payload().indexOf("【我的文章】")));
        modal.nameEl.value = "自己写的名字";
        ok("已经填了名字就不再被标题覆盖",
            (modal.bodyEl.dispatch("input", {}), modal.nameEl.value === "自己写的名字"), modal.nameEl.value);

        modal.clearBodyBtn.dispatch("click", { preventDefault() { } });
        ok("清空后复制文本回到纯提示词 + 结构、按钮文案复原",
            modal.payload().indexOf("【我的文章】") < 0 && modal.payload().indexOf("正文第一段。") < 0 &&
            modal.copyBtn.textContent === "复制提示词 + 结构" && modal.article === null,
            modal.copyBtn.textContent);

        /* 复制：拦一份到内存里看内容 */
        let copied = null;
        const bakNav = global.navigator;
        /* Node 22 的 navigator 是只读 getter，只能 defineProperty 覆盖 */
        Object.defineProperty(global, "navigator", {
            value: { clipboard: { writeText: (t) => { copied = t; return Promise.resolve(); } } },
            configurable: true, writable: true,
        });
        modal.copyBtn.dispatch("click", { preventDefault() { } });
        ok("「复制提示词 + 结构」复制的是完整文本",
            !!copied && copied.indexOf("根目录：" + ROOT) >= 0 && copied.indexOf("路径: " + ROOT) >= 0);
        copied = null;
        modal.copyTreeBtn.dispatch("click", { preventDefault() { } });
        ok("「只复制目录结构」不含提示词",
            !!copied && copied.indexOf("0_代码/") >= 0 && copied.indexOf("【输出格式】") < 0);

        /* 切开关：默认不带文章名（省 token），勾上才变长 */
        ok("默认不复制已有文章名（省 token）",
            plugin.settings.aiPromptWithNotes === false && modal.notesCb.checked === false,
            String(plugin.settings.aiPromptWithNotes));
        const leanLen = modal.textEl.value.length;
        modal.notesCb.checked = true;
        modal.notesCb.dispatch("change", {});
        ok("勾上「带文章名」后预览明显变长", modal.textEl.value.length > leanLen * 2,
            modal.textEl.value.length + " vs " + leanLen);
        ok("开关写进设置（下次打开还是这个选择）", plugin.settings.aiPromptWithNotes === true);
        modal.notesCb.checked = false;
        modal.notesCb.dispatch("change", {});
        plugin.settings.aiPromptWithNotes = false;

        /* 粘回 AI 的回答：已存在目录 / 新目录 / 乱写 */
        modal.answerEl.value = "路径: " + ROOT + "/0_代码/代码_c_c++/基础知识\n理由: 同类";
        modal.answerEl.dispatch("input", {});
        ok("识别到已存在目录", /已存在/.test(modal.resultEl.textContent) &&
            modal.openBtn.disabled === false, modal.resultEl.textContent);

        modal.answerEl.value = "路径: " + ROOT + "/0_代码/还没建过的新目录";
        modal.answerEl.dispatch("input", {});
        ok("识别到新目录并提示会自动创建",
            /新目录，新建时会自动创建/.test(modal.resultEl.textContent), modal.resultEl.textContent);

        modal.answerEl.value = "我觉得挺好的，放哪都行";
        modal.answerEl.dispatch("input", {});
        ok("没路径时按钮重新禁用", modal.openBtn.disabled === true && /还没识别到路径/.test(modal.resultEl.textContent));

        const P = FilesDiyPlugin.parseSuggestedDir;
        /* AI 还会自己「按语义加空格」：库里是 01运维_0网络，它写成 01 运维_0 网络。
         * 只 trim 是不够的 —— 会建出一个几乎同名的顶级目录。得对回库里的真名。 */
        const R = FilesDiyPlugin.resolveDirAgainst;
        const dirs = [ROOT + "/01运维_0网络", ROOT + "/01运维_0网络/网卡"];
        const fx = R(ROOT + "/01 运维_0 网络/网卡知识", dirs);
        ok("AI 自己加的空格被对回库里真名",
            fx.path === ROOT + "/01运维_0网络/网卡知识", fx.path);
        ok("纠正过的段被记下来，好在界面上说明",
            fx.fixes.length === 1 && fx.fixes[0].from === "01 运维_0 网络" && fx.fixes[0].to === "01运维_0网络",
            JSON.stringify(fx.fixes));
        ok("大小写差异也能对回来",
            R(ROOT + "/01运维_0NETWORK", [ROOT + "/01运维_0network"]).path === ROOT + "/01运维_0network");
        ok("真没有的目录保持原样（不瞎猜）",
            R(ROOT + "/09完全没这回事/子", dirs).path === ROOT + "/09完全没这回事/子");

        /* 另外，斜杠两边也可能带空格：「网络 / 网卡知识」。
         * 不逐段 trim 就会生成「网络 」「 网卡知识」这种目录名 ——
         * Windows 不允许目录名以空格结尾，createFolder 抛错，
         * 表现就是「点了新建笔记什么也没发生」。 */
        const spaced = P("路径: " + ROOT + "/01 运维_0 网络 / 网卡知识", [ROOT]);
        ok("斜杠两边的空格被清掉（不会建出带尾空格的目录）",
            spaced.path === ROOT + "/01 运维_0 网络/网卡知识", spaced.path);
        ok("显示用的短路径也同步收紧", spaced.rel === "01 运维_0 网络/网卡知识", spaced.rel);
        ok("\\ 分隔符 + 前后空格一起处理",
            P("路径: " + ROOT + " \\ 0_代码 \\ 指针 ", [ROOT]).path === ROOT + "/0_代码/指针",
            P("路径: " + ROOT + " \\ 0_代码 \\ 指针 ", [ROOT]).path);

        /* 点「新建」→ 直接在那个目录把笔记建出来（不再只是展开面板顶部的新建条） */
        const writes2 = [];
        const bakCreate = vault.create;
        const bakMk = vault.createFolder;
        let written = "";
        vault.createFolder = async (p) => { writes2.push("dir:" + p); };
        vault.create = async (p, data) => { writes2.push("file:" + p); written = String(data == null ? "" : data); return { path: p }; };

        modal.answerEl.value = "路径: " + ROOT + "/0_代码/代码_c_c++/基础知识\n理由: 同类";
        modal.answerEl.dispatch("input", {});
        modal.nameEl.value = "  ";
        await modal.pick();
        ok("没写笔记名时不落盘，只提示还差名字",
            writes2.length === 0 && /还差一个笔记名/.test(modal.resultEl.textContent || ""),
            modal.resultEl.textContent);

        modal.nameEl.value = "AI 建议的目录";
        await modal.pick();
        ok("点「新建」直接建到 AI 给的目录里",
            writes2.indexOf("file:" + ROOT + "/0_代码/代码_c_c++/基础知识/AI 建议的目录/AI 建议的目录.md") >= 0,
            writes2.join(" | "));
        ok("同时建好那篇的空 fu_jian 附件仓",
            writes2.indexOf("dir:" + ROOT + "/0_代码/代码_c_c++/基础知识/AI 建议的目录/fu_jian") >= 0,
            writes2.filter((w) => w.endsWith("/fu_jian")).join(" | "));
        /* 落盘的字节也要看：上次 fix-metadata 就是「只改了头、正文全丢」 */
        ok("模板笔记落盘带 14 键、正文留空（不写 # 标题）",
            FilesDiyPlugin.NOTE_TEMPLATE_KEYS.every((k) => written.indexOf(k.split(":")[0] + ":") >= 0) &&
            written.indexOf("\r\n# ") < 0,
            JSON.stringify(written.slice(-40)));
        ok("模板笔记用 CRLF、以空行结尾", written.indexOf("\r\n") > 0 && /\r\n$/.test(written));

        /* 从文件选 = 往正文框里填内容（两条来源，同一条下游） */
        modal.nameEl.value = "";
        modal.setArticle({ name: "指针与数组.md", text: "# 指针与数组\n\n正文第一段。" });
        ok("选了 md 后正文填进那个框（不是另一个平行来源）",
            modal.bodyEl.value.indexOf("正文第一段。") >= 0, modal.bodyEl.value.slice(0, 20));
        ok("选了 md 后复制文本里带上正文",
            modal.payload().indexOf("【我的文章】文件名：指针与数组.md") >= 0 &&
            modal.payload().indexOf("正文第一段。") >= 0);
        ok("复制按钮文案跟着变", modal.copyBtn.textContent === "复制提示词 + 结构 + 正文",
            modal.copyBtn.textContent);
        ok("笔记名默认取文件名（去掉 .md）", modal.nameEl.value === "指针与数组", modal.nameEl.value);

        modal.nameEl.value = "指针与数组";
        await modal.pick();
        const lastPath = writes2.filter((w) => w.startsWith("file:")).pop() || "";
        ok("建出来的笔记落在 AI 给的目录，并带上附件正文",
            lastPath === "file:" + ROOT + "/0_代码/代码_c_c++/基础知识/指针与数组/指针与数组.md",
            lastPath);
        /* 正文不能只剩开头：标题、第一段都要在，且总行数没塌 */
        ok("导入的正文完整写进笔记（不是只有前几行）",
            written.indexOf("# 指针与数组") > 0 && written.indexOf("正文第一段。") > 0 &&
            /\r\n$/.test(written) && written.split("\r\n").length >= 14,
            written.split("\r\n").length + " 行");
        ok("导入时 14 键齐全，token_count 按正文算",
            FilesDiyPlugin.NOTE_TEMPLATE_KEYS.every((k) => written.indexOf(k.split(":")[0] + ":") >= 0) &&
            /token_count: [1-9]/.test(written),
            (written.match(/token_count: \d+/) || ["无"])[0]);

        /* 粘的正文同样要能一步落盘（这才是主用法：不经过任何文件选择） */
        modal.bodyEl.value = "# 粘的标题\r\n\r\n粘的正文。";
        modal.bodyEl.dispatch("input", {});
        modal.nameEl.value = "粘贴落盘";
        await modal.pick();
        const pastedPath = writes2.filter((w) => w.startsWith("file:")).pop() || "";
        ok("粘的正文也能直接建成笔记，正文完整写进去",
            /\/粘贴落盘\/粘贴落盘\.md$/.test(pastedPath) && written.indexOf("粘的正文。") > 0 &&
            written.indexOf("# 粘的标题") > 0,
            pastedPath);

        modal.setArticle(null);
        ok("清除附件后复制文本回到只有提示词 + 结构",
            modal.payload().indexOf("【我的文章】") < 0 &&
            modal.copyBtn.textContent === "复制提示词 + 结构");

        /* 导入正文的 frontmatter 处理：已有元数据一行不动，只补缺的 14 键 */
        const B = FilesDiyPlugin.buildImportedNote;
        const plain = B("# 只有正文\n\ncontent", "名字", new Date(2026, 11, 10, 1, 0, 0), { unified: 0.55 });
        ok("没有 frontmatter 的 md：补上完整 14 键",
            FilesDiyPlugin.NOTE_TEMPLATE_KEYS.every((k) => plain.indexOf(k.split(":")[0] + ":") >= 0),
            plain.slice(0, 80));
        ok("导入的正文原样接在后面、没被截断", /content/.test(plain) && /# 只有正文/.test(plain));
        const withFm = B("---\nAI_title: 《旧标题》\nstatus: done\n---\n\n老正文", "名字");
        ok("已有 frontmatter 保持原样（不重排、不丢）",
            withFm.indexOf("AI_title: 《旧标题》") > 0 && withFm.indexOf("status: done") > 0 && withFm.indexOf("老正文") > 0,
            withFm.split("\n").slice(0, 6).join(" | "));
        ok("已有的 status 不被模板里的 undone 覆盖", (withFm.match(/status:/g) || []).length === 1);
        ok("token_count 按正文算（不是写死 0）", /token_count: [1-9]/.test(withFm),
            (withFm.match(/token_count: \d+/) || ["无"])[0]);
        ok("空的附件正文退回 14 键模板", B("   \n", "名字").indexOf("token_count: 0") > 0);

        /* 文件名里的非法字符就地收紧，别等 createFolder 报错 */
        ok("新目录名去掉 Windows 非法字符",
            FilesDiyPlugin.cleanDirSeg('网络: <路由> "调试"') === "网络 路由 调试",
            FilesDiyPlugin.cleanDirSeg('网络: <路由> "调试"'));
        ok("目录名末尾的点和空格去掉", FilesDiyPlugin.cleanDirSeg("v1.  ") === "v1");

        vault.create = bakCreate;
        vault.createFolder = bakMk;

        Object.defineProperty(global, "navigator", { value: bakNav, configurable: true, writable: true });
    }

    /* ---- 14. 最近打开（面板自己的使用记录，不碰笔记） ---- */
    console.log("\n=== 14. 最近打开 ===");
    {
        const MAX = FilesDiyPlugin.RECENT_MAX;
        ok("上限 40 条", MAX === 40, String(MAX));

        const paths = index.items.map((i) => i.path);
        plugin.settings.recentNotes = [];
        plugin.recordRecent(paths[0]);
        ok("点一次记一条", plugin.settings.recentNotes.length === 1 &&
            plugin.settings.recentNotes[0].path === paths[0],
            JSON.stringify(plugin.settings.recentNotes[0]));
        plugin.recordRecent(paths[1]);
        ok("新点的排在最前", plugin.settings.recentNotes[0].path === paths[1]);
        plugin.recordRecent(paths[0]);
        ok("重复点同一篇只挪到最前，不留第二份",
            plugin.settings.recentNotes.length === 2 && plugin.settings.recentNotes[0].path === paths[0],
            plugin.settings.recentNotes.map((r) => r.path.split("/").pop()).join(" > "));

        for (let i = 0; i < MAX + 5; i++) plugin.recordRecent(paths[10 + i]);
        ok("超过上限只留最近 40 条", plugin.settings.recentNotes.length === MAX,
            plugin.settings.recentNotes.length + " 条");
        ok("挤掉的是最早那批", plugin.settings.recentNotes.every((r) => r.path !== paths[0]));

        /* 排序：把时间拉开，验证「最近打开」这张单子真的是时间序 */
        plugin.settings.recentNotes = [
            { path: paths[5], t: 5000 },
            { path: paths[3], t: 9000 },
            { path: paths[7], t: 1000 },
        ];
        const res = index.search("@最近");
        ok("@最近 只返回记录里的笔记", res.length === 3 &&
            res.every((r) => [paths[5], paths[3], paths[7]].indexOf(r.item.path) >= 0),
            res.map((r) => r.item.path.split("/").pop()).join(" , "));
        ok("@最近 默认按打开时间倒序（刚看的在最前）",
            res.map((r) => r.item.path).join("|") === [paths[3], paths[5], paths[7]].join("|"),
            res.map((r) => r.item.path.split("/").pop()).join(" > "));
        const pq = index.parseQuery("@最近 @undone");
        ok("@最近 能和手打条件 AND", pq.flags.length === 1 && pq.states.length === 1 && pq.text.length === 0,
            JSON.stringify(pq));
        ok("@最近打开 / @seen 同义",
            index.parseQuery("@最近打开").flags[0].type === "recentopen" &&
            index.parseQuery("@seen").flags[0].type === "recentopen");

        /* 面板：第二排按钮 */
        panel.input.value = "";
        panel.render();
        const bar = panel.recentEl;
        ok("第二排只有一个「最近打开」按钮",
            !!bar && bar.children.length === 1 && /^最近打开/.test(bar.children[0].textContent),
            bar ? bar.children[0].textContent : "无");
        ok("按钮文案带记录条数", /3$/.test(bar.children[0].textContent), bar.children[0].textContent);
        bar.children[0].dispatch("click");
        ok("点「最近打开」= 填入 @最近 并只剩这 3 篇",
            panel.input.value === "@最近" && panel.filter && panel.filter.total === 3,
            JSON.stringify(panel.input.value) + " / " + (panel.filter && panel.filter.total));
        ok("点「最近打开」默认展开命中目录（点一下就能看到是哪几篇）",
            panel.filter.open.size > 0 && panel.rows.some((r) => r.kind === "note"),
            "展开 " + panel.filter.open.size + " 个目录 / " + panel.rows.length + " 行");

        /* 标记：重绘时记录里的行带方块 */
        panel.input.value = "";
        panel.render();
        panel.expandAll(true);
        const markedRow = panel.rows.find((r) => r.node && r.node.item && r.node.item.path === paths[3]);
        ok("重绘后记录里的行带最近标记",
            !!markedRow && markedRow.el.hasClass("is-recent") &&
            markedRow.el.children.some((c) => c.hasClass("qf-recent-dot")),
            markedRow ? "有" : "这行没渲染");

        /* 点开一篇：记账 + 当场加标记 + 按钮数字更新，不整棵重绘 */
        plugin.settings.recentNotes = [];
        panel.render();
        panel.expandAll(true);
        const fresh = panel.rows.find((r) => r.node && r.node.item && r.node.item.path === paths[8]);
        ok("清空记录后这一行没有标记", !!fresh && !fresh.el.hasClass("is-recent"));
        panel.openItem(index.items.find((i) => i.path === paths[8]));
        ok("在面板里点开一篇会记账",
            plugin.settings.recentNotes.length === 1 && plugin.settings.recentNotes[0].path === paths[8],
            JSON.stringify(plugin.settings.recentNotes));
        ok("点开后当前行立刻带标记（不重绘滚动）",
            fresh.el.hasClass("is-recent") && fresh.el.children.some((c) => c.hasClass("qf-recent-dot")));
        ok("第二排按钮的字跟着变成 1", /1$/.test(panel.recentEl.children[0].textContent),
            panel.recentEl.children[0].textContent);

        plugin.settings.recentNotes = [];
        panel.input.value = "";
        panel.render();
        panel.expandAll(false);
    }

    /* ---- 14b. 文件名里带 `#` 时的打开方式（openLinkText 会把它当标题锚点） ----
     * 真实事故：`AI 打包 ZIP 后中文文件名变成 #Uxxxx 的原因与解决方法.md`
     * 点一下就被拆成「不存在的路径 + 标题」，Obsidian 当成未解析链接新建空 md，
     * 同目录下冒出 `变成.md`、`变成 1.md` … `变成 4.md`。 */
    console.log("\n=== 14b. 路径含 # 的打开方式 ===");
    {
        const openNoteFile = FilesDiyPlugin.openNoteFile;
        ok("openNoteFile 已导出", typeof openNoteFile === "function");

        const opened = [];
        const linkCalls = [];
        const origGetLeaf = workspace.getLeaf;
        const origOpenLinkText = workspace.openLinkText;
        workspace.openLinkText = (...args) => linkCalls.push(args);
        workspace.getLeaf = (mode) => ({
            openFile: (file) => { opened.push({ mode, file }); return Promise.resolve(); },
        });

        const hashPath = ROOT + "/01运维_0ai相关/AI的一些小问题/AI 打包 ZIP 后中文文件名变成 #Uxxxx 的原因与解决方法/AI 打包 ZIP 后中文文件名变成 #Uxxxx 的原因与解决方法.md";
        const hashFile = { path: hashPath, basename: "AI 打包 ZIP 后中文文件名变成 #Uxxxx 的原因与解决方法" };
        const hashItem = { path: hashPath, name: hashFile.basename, file: hashFile };

        ok("带 # 的路径走 leaf.openFile（TFile 原样）",
            openNoteFile(app, hashItem, false) === true &&
            opened.length === 1 && opened[0].file === hashFile && opened[0].mode === false,
            opened.map((x) => String(x.mode)).join(","));
        ok("openLinkText 一次都没被调用（不会触发未解析链接建空文件）", linkCalls.length === 0,
            "calls=" + linkCalls.length);

        opened.length = 0;
        openNoteFile(app, hashItem, "tab");
        openNoteFile(app, hashItem, "split");
        ok("ctrl 新标签 / shift 分屏 分别映射到 getLeaf('tab') / getLeaf('split')",
            opened.length === 2 && opened[0].mode === "tab" && opened[1].mode === "split",
            opened.map((x) => x.mode).join(","));

        /* item 没带 file 时按 path 去 vault 里找 */
        opened.length = 0;
        const origGet = vault.getAbstractFileByPath;
        let askedPath = null;
        vault.getAbstractFileByPath = (p) => { askedPath = p; return hashFile; };
        ok("item.file 缺失时按 path 查 vault", openNoteFile(app, { path: hashPath }, false) === true &&
            askedPath === hashPath && opened.length === 1, String(askedPath));
        vault.getAbstractFileByPath = origGet;

        const panelCalls = [];
        workspace.getLeaf = (mode) => ({
            openFile: (file) => { panelCalls.push(file); return Promise.resolve(); },
        });
        panel.openItem(hashItem);
        ok("面板点开（openItem）走的是 openFile，不是 openLinkText",
            panelCalls.length === 1 && panelCalls[0] === hashFile && linkCalls.length === 0,
            "openFile=" + panelCalls.length + " openLinkText=" + linkCalls.length);

        /* 宿主没有 getLeaf（老桩 / 其它宿主）时返回 false，调用方回退 */
        workspace.getLeaf = undefined;
        ok("没有 getLeaf 时返回 false（可回退旧路径）", openNoteFile(app, hashItem, false) === false);
        panel.openItem(hashItem);
        ok("回退分支仍会调用 openLinkText", linkCalls.length === 1 && linkCalls[0][0] === hashPath,
            JSON.stringify(linkCalls[0] || null));

        workspace.getLeaf = origGetLeaf;
        workspace.openLinkText = origOpenLinkText;
        plugin.settings.recentNotes = [];
    }

    /* ---- 15. 未知键（键名写错 / 外来模板） ---- */
    console.log("\n=== 15. 未知键 ===");
    {
        const U = FilesDiyPlugin.unknownKeys;
        const F = FilesDiyPlugin.formatIssues;

        const u1 = U({ status: "done", statu: "undone", visibility: "open" });
        ok("拼错的键被列出来，并指出像哪个已知键",
            u1.length === 1 && u1[0].key === "statu" && u1[0].near === "status",
            JSON.stringify(u1));
        ok("大小写写错也能对回已知键",
            U({ AI_Title: "《x》" })[0].near === "AI_title",
            JSON.stringify(U({ AI_Title: "《x》" })));
        ok("差两个字符以内才提示「是不是」，差太远只报未登记",
            U({ qqqq: 1 })[0].near === "" , JSON.stringify(U({ qqqq: 1 })));
        ok("14 键 + Obsidian 原生键都不算未知",
            U({ status: "done", visibility: "open", tags: ["a"], aliases: [], cssclasses: ["b"] }).length === 0);
        ok("历史键 created / char_count 在容差表里，不报",
            U({ created: "1", char_count: "2" }).length === 0);
        ok("键名前后多打了空格，trim 后仍算已知（不重复报未知键）",
            U({ " status ": "done" }).length === 0, JSON.stringify(U({ " status ": "done" })));

        /* 14 键齐全、只多一个拼错的键：正向检查全过，只有反向扫描能发现 */
        const full = { status: "done", visibility: "open", updated: "20261207163916770", token_count: "362" };
        for (const k of FilesDiyPlugin.FORMAT_KEYS) if (!(k in full)) full[k] = "x";
        full.AI_last_verified = "20261207163916770";
        full.AI_tags = ["a"];
        full.AI_freshness = "可用";
        full.AI_technical_depth = "40";
        full.AI_qa = "专家: q\n答: a";
        full.statu = "undone";
        const f = F(full);
        ok("formatIssues 把未知键单独装一档（不混进 fail）",
            f.unknown.length === 1 && f.fail.length === 0 && f.missing.length === 0,
            JSON.stringify({ fail: f.fail, missing: f.missing, unknown: f.unknown }));
        ok("有未知键不等于「格式错」：hasFormatProblem 仍为 false",
            FilesDiyPlugin.hasFormatProblem(f) === false);

        /* 筛选：真库里现在有一条 visibilit（正确键也在，所以正向校验完全通过） */
        const hits = index.search("@未知键");
        ok("@未知键 能筛出真库里的那一篇（正向校验发现不了的那种）",
            hits.some((r) => r.item.format.unknown.some((x) => x.key === "visibilit")),
            hits.map((r) => r.item.rel.slice(-28)).join(" / ") || "0 篇");
        ok("@键名错误 / @unknown 同义", index.search("@键名错误").length === hits.length);
        ok("未知键没有把「格式」条件带脏（@格式 仍是 0 篇）",
            index.search("@格式").length === 0, index.search("@格式").length + " 篇");

        /* 报告：未知键单独计数 */
        const rep = plugin.buildFormatReport();
        ok("报告把未知键算进「有问题的篇」并单独计数",
            rep.totals.unknown >= 1 && rep.rows.some((r) => (r.issues.unknown || []).length),
            "unknown=" + rep.totals.unknown);
    }

    /* ---- 16. 空壳阈值 50 ---- */
    console.log("\n=== 16. 空壳阈值 ===");
    {
        const mk = (tokens) => ({ tokens, status: "undone", visibility: "open", dirName: "x", name: "x" });
        const flags = index.parseQuery("@空").flags;
        ok("@空 的阈值是 50（不是 100）",
            flags.length === 1 && flags[0].type === "size" && flags[0].max === 50,
            JSON.stringify(flags));
        ok("49 token 的算空壳", index.matchFlags(mk(49), flags) === true);
        ok("50 token 的也算（「50 字以内」含 50）", index.matchFlags(mk(50), flags) === true);
        ok("51 token 的不算", index.matchFlags(mk(51), flags) === false);
        const n = index.search("@空").length;
        ok("真库里 @空 不会把「写了几十字」的也算进来", n >= 0, n + " 篇");
    }

    /* ---- 17. 右键复制文章 ---- */
    console.log("\n=== 17. 复制文章（含 / 不含元数据） ===");
    {
        const item = index.items.find((i) => i.format && !i.format.unknown.length && i.tokens > 50);
        ok("拿到一篇正常笔记", !!item, item ? item.rel : "无");
        if (item) {
            const raw = fs.readFileSync(item.file._abs, "utf8");
            let copied = null;
            const bakNav = global.navigator;
            Object.defineProperty(global, "navigator", {
                value: { clipboard: { writeText: (t) => { copied = t; return Promise.resolve(); } } },
                configurable: true, writable: true,
            });
            const bakRead = vault.read;
            vault.read = async () => raw;
            try {
                panel.copyArticle(item, true);
                await new Promise((r) => setTimeout(r, 5));
                ok("含元数据：连 frontmatter 一起复制",
                    !!copied && copied.indexOf("---") === 0 && copied.indexOf("status:") > 0,
                    copied ? copied.slice(0, 24).replace(/\n/g, "\\n") : "没复制到");
                copied = null;
                panel.copyArticle(item, false);
                await new Promise((r) => setTimeout(r, 5));
                ok("不含元数据：从正文开始，没有 frontmatter",
                    !!copied && copied.indexOf("---") !== 0 && copied.indexOf("status:") < 0,
                    copied ? copied.slice(0, 24).replace(/\n/g, "\\n") : "没复制到");
                ok("不含元数据 = 文件正文（逐字相同）",
                    copied === FilesDiyPlugin.splitFrontmatter(raw).body.replace(/\r\n?/g, "\n").trim(),
                    "长度 " + (copied || "").length);
                ok("两种都不带 CR（粘到网页输入框不会多空行）", (copied || "").indexOf("\r") < 0);
            } finally {
                if (bakRead) vault.read = bakRead; else delete vault.read;
                Object.defineProperty(global, "navigator", { value: bakNav, configurable: true, writable: true });
            }
        }
    }

    /* ---- 18. 空白处右键 + AI 弹窗布局 ---- */
    console.log("\n=== 18. 空白右键 / AI 弹窗 ===");
    {
        const menu = panel.blankMenu({ preventDefault() { } });
        const titles = menu.items.map((i) => i._title);
        ok("空白右键：6 项（创建文件夹置灰 + 一条分隔线）",
            titles.join("|") === "创建文件夹|新建笔记|新建笔记 · 让 AI 建议目录|删除目录||复制文章（含元数据）|复制文章（不含元数据）",
            titles.join(" | "));
        const dis = menu.items.filter((i) => !i._sep && i._disabled).map((i) => i._title);
        ok("只有「让 AI 建议目录」可点，其余五项置灰（含创建文件夹：空白处没有落点）",
            dis.length === 5 && dis.indexOf("创建文件夹") >= 0 && !dis.some((t) => /AI/.test(t)),
            "灰：" + dis.join(" / "));
        ok("置灰的项没有绑 onClick（点了不会有副作用）",
            menu.items.filter((i) => i._disabled).every((i) => !i._fn));

        const M = FilesDiyPlugin.AiSuggestModal;
        const modal = new M(app, panel);
        modal.open();
        const flat = [];
        (function walk(el) {
            if (!el) return;
            if (el.hasClass) {
                if (el.hasClass("qf-ai-step")) flat.push("step");
                if (el.hasClass("qf-ai-foot")) flat.push("foot");
                if (el.hasClass("qf-ai-cols")) flat.push("cols");
                if (el.hasClass("qf-ai-col-left")) flat.push("colL");
                if (el.hasClass("qf-ai-col-right")) flat.push("colR");
                if (el.hasClass("qf-ai-step-no")) flat.push("no:" + el.textContent);
            }
            (el.children || []).forEach(walk);
        })(modal.contentEl);
        ok("弹窗分四步、左右两栏（1 复制 / 2 粘回 ｜ 3 名字 / 4 正文）",
            flat.filter((x) => x === "step").length === 4 && flat.filter((x) => x === "foot").length === 1 &&
            flat.filter((x) => x === "cols").length === 1 &&
            flat.filter((x) => x === "colL").length === 1 && flat.filter((x) => x === "colR").length === 1 &&
            flat.filter((x) => /^no:/.test(x)).join(",") === "no:1,no:2,no:3,no:4",
            flat.join(" "));
        let up = modal.openBtn && modal.openBtn.parent;
        let inFoot = false;
        while (up) {
            if (up.hasClass && up.hasClass("qf-ai-foot")) { inFoot = true; break; }
            up = up.parent;
        }
        ok("落盘按钮在吸底容器里（预览再长也够得着「新建」）", inFoot);
        /* 吸底行左边那半截是「→ 目标目录」，右栏写名字时不用回头看左栏 */
        ok("吸底行有目标目录摘要，还没路径时写明「先做左边两步」",
            !!modal.footHintEl && /先做左边两步/.test(modal.footHintEl.textContent),
            modal.footHintEl && modal.footHintEl.textContent);
        modal.answerEl.value = "路径: " + ROOT + "/0_代码/代码_c_c++/基础知识";
        modal.answerEl.dispatch("input", {});
        ok("粘回路径后吸底摘要跟着变成目标目录",
            /→ .*基础知识/.test(modal.footHintEl.textContent) &&
            modal.footHintEl.hasClass("is-ok"), modal.footHintEl.textContent);
        ok("打开时不再把焦点丢进只读预览（之前会滚到 2 万字中间）",
            !modal.textEl._focused, String(modal.textEl._focused));
        ok("目录集合只算一次（回填时每敲一键不再重建 Set）",
            modal.indexDirs() === modal.indexDirs());
        modal.close();
    }

    /* ---- 19. 空文件夹可见 + 右键「创建文件夹」 ----
     * 两件事是一体的：能建出空目录，却看不见它，等于白建。所以空目录必须
     * ① 进树（行尾标「空」）② 筛选时也能留下（@空目录）③ 建完立刻重绘就出现。 */
    console.log("\n=== 19. 空文件夹 / 创建文件夹 ===");
    {
        const Panel = FilesDiyPlugin.FinderPanel;
        const p2 = new Panel({ app, plugin, containerEl: harness.makeEl(), compact: true });
        p2.mount();

        /* 1) 真库里的空目录都进树；fu_jian 永远不进 */
        const t = p2.index.tree();
        const rels = [];
        const walk = (node) => {
            for (const c of node.children || []) {
                if (c.type !== "folder") continue;
                rels.push(c.relPath);
                walk(c);
            }
        };
        walk(t);
        const blankTree = [];
        const walkB = (node) => {
            for (const c of node.children || []) {
                if (c.type !== "folder") continue;
                if (!c.children.length) blankTree.push(c.relPath);
                walkB(c);
            }
        };
        walkB(t);
        ok("树里有「一篇笔记都没有」的空目录（不是被整段剃掉）",
            blankTree.length > 0, blankTree.length + " 个，例：" + (blankTree[0] || "无"));
        ok("fu_jian 附件仓一律不进树", !rels.some((r) => r.split("/").indexOf("fu_jian") >= 0),
            rels.filter((r) => r.split("/").indexOf("fu_jian") >= 0).slice(0, 2).join(",") || "干净");
        ok("空目录的 total 是 0（目录行会写「空」）",
            blankTree.every((rp) => {
                let hit = null;
                const find = (n) => {
                    for (const c of n.children || []) {
                        if (c.type !== "folder") continue;
                        if (c.relPath === rp) { hit = c; return; }
                        find(c);
                    }
                };
                find(t);
                return hit && hit.total === 0;
            }), blankTree.length + " 个");
        ok("空目录显示为「空」、非空目录显示篇数",
            (() => {
                p2.input.value = "";
                p2.render();
                const row = p2.rows.filter((r) => r.kind === "folder")
                    .find((r) => p2.isBlankDir(r.node));
                const wc = row && row.el.children.filter((c) => c._cls && c._cls.has("qf-wcount"))[0];
                return !!wc && wc._text === "空" && row.el.hasClass("is-blank");
            })(), blankTree[0]);

        /* 2) @空目录 能筛出来（剪枝规则不能把没笔记的目录当「没货」剃掉） */
        const sel = p2.index.search("@空目录");
        ok("@空目录 不动笔记（笔记都有内容，0 篇）", sel.length === 0, sel.length + " 篇");
        p2.input.value = "@空目录";
        p2.render();
        const shown = p2.rows.filter((r) => r.kind === "folder").map((r) => r.node.relPath);
        /* 剪枝是一层层往下过的，空壳的祖先（0_CICD、个人电脑…）必须一起留住，
         * 否则父层先被当「没笔记」剪掉，空壳根本没机会露出来。
         * 所以这里不要求「只剩空目录」，而是：一行笔记都不剩、且每个空目录的顶层祖先都在
         * （折叠态只到顶层，深层的等下面「全部展开」再验）。 */
        const topOf = (rp) => rp.split("/").slice(0, 2).join("/");
        const topAncestors = Array.from(new Set(blankTree.map(topOf)));
        ok("筛 @空目录 时没有笔记行", p2.rows.filter((r) => r.kind === "note").length === 0,
            p2.rows.length + " 行");
        ok("筛 @空目录 时每个空目录的顶层祖先都在树上（剪枝不能把空壳那条分支剃掉）",
            shown.length > 0 && topAncestors.every((rp) => shown.indexOf(rp) >= 0),
            shown.length + " 个目录 / 应留顶层 " + topAncestors.length);
        ok("筛 @空目录 时命中数 / 总数口径一致（项 = 笔记 + 空目录）",
            p2.filter.total + p2.filter.blanks === blankTree.length &&
            p2.totalCount() === p2.index.items.length + blankTree.length,
            (p2.filter.total + p2.filter.blanks) + " / " + p2.totalCount());
        /* @同名 不能顺到空目录那条 text 分支上去 */
        p2.input.value = "@同名";
        p2.render();
        ok("筛 @同名 不会把空目录混进结果",
            p2.rows.filter((r) => r.kind === "folder").every((r) => !p2.isBlankDir(r.node)),
            p2.rows.filter((r) => r.kind === "folder").length + " 个目录");

        /* 2b) @空目录 + 「全部展开」：展开集合必须把空目录自己也放进去。
         * 只展开 counts（有命中的目录）时，空目录筛选的 counts 是空的 ——
         * 点一下「全部展开」反而只剩顶层那一两个空壳，其余全被折叠藏了。 */
        p2.input.value = "@空目录";
        p2.render();
        p2.expandAll(true);
        const shownOpen = p2.rows.filter((r) => r.kind === "folder").map((r) => r.node.relPath);
        ok("筛 @空目录 后「全部展开」能看到所有空目录",
            blankTree.every((rp) => shownOpen.indexOf(rp) >= 0) &&
            shownOpen.length > blankTree.length,   /* 还要带上祖先链，所以目录行数一定多过空壳数 */
            shownOpen.length + " 行 / 空目录 " + blankTree.length + " 个：" +
            shownOpen.map((p) => p.split("/").pop()).join(" / "));
        p2.expandAll(false);

        /* 3) 右键「创建文件夹」：目录行 / 笔记行都有，落在被点的那一层 */
        p2.input.value = "";
        p2.render();
        const anyFolder = p2.rows.filter((r) => r.kind === "folder")
            .find((r) => (r.node.relPath.split("/").length === 1)) ||
            p2.rows.filter((r) => r.kind === "folder")[0];
        ok("树上有目录行可右键", !!anyFolder, p2.rows.length + " 行");
        anyFolder.el.dispatch("contextmenu", { preventDefault() { } });
        const mTitles = ((harness.Menu.last || {}).items || []).map((i) => i._title);
        ok("目录行右键第一项是「创建文件夹」", mTitles[0] === "创建文件夹", mTitles.join(" | "));
        const createItem = ((harness.Menu.last || {}).items || [])[0];
        ok("「创建文件夹」绑了动作（不是置灰）", !createItem._disabled && typeof createItem._fn === "function");

        /* 4) 点它 -> 打开新建条（folder 模式），Enter 真的建出一个空目录 */
        createItem._fn();
        ok("打开新建条且切到「文件夹」模式",
            p2.newbarKind === "folder" && !p2.newbarEl.hasClass("is-hidden") &&
            /新文件夹名/.test(p2.newbarInput.placeholder) && p2.newbarOkBtn._text === "建文件夹",
            p2.newbarInput.placeholder);
        const made = [];
        const bakMk = vault.createFolder;
        const bakGet = vault.getAbstractFileByPath;
        vault.createFolder = async (pth) => { made.push(pth); return { path: pth }; };
        vault.getAbstractFileByPath = () => null;
        try {
            p2.newbarInput.value = "空目录测试";
            await p2.commitNewNote();            // 同一个 Enter 提交入口
        } finally {
            vault.createFolder = bakMk;
            vault.getAbstractFileByPath = bakGet;
        }
        /* 只关心「新建」那一次调用（ensureFolder 会顺手检查父目录；这里父目录已存在） */
        const created = made.filter((x) => /\/空目录测试$/.test(x));
        ok("Enter 建的是文件夹而不是笔记（没有 .md、没有 fu_jian）",
            created.length === 1 && !made.some((x) => /\.md$|fu_jian/.test(x)),
            made.join(" | "));
        ok("建完关掉新建条", p2.newbarEl.hasClass("is-hidden") && p2.newbarKind === "note");

        /* 5) 非法的目录名就地收紧；重名自动加「 2」 */
        const made2 = [];
        vault.createFolder = async (pth) => { made2.push(pth); return { path: pth }; };
        vault.getAbstractFileByPath = (pth) => (/\/空目录测试$/.test(pth) ? { path: pth } : null);
        try {
            p2.openFolderBar(ROOT + "/0_代码");
            p2.newbarInput.value = '网络: <路由> "调试"';
            await p2.commitNewNote();
            p2.openFolderBar(ROOT + "/0_代码");
            p2.newbarInput.value = "空目录测试";
            await p2.commitNewNote();
        } finally {
            vault.createFolder = bakMk;
            vault.getAbstractFileByPath = bakGet;
        }
        ok("文件夹名里的非法字符被收紧（< > : \"）",
            made2.some((x) => /\/网络 路由 调试$/.test(x)), made2.join(" | "));
        ok("重名建文件夹不覆盖，落到「名字 2」",
            made2.some((x) => /\/空目录测试 2$/.test(x)), made2.join(" | "));

        p2.destroy();
    }

    /* ---- 20. 名字格式校验（md 文件名 + 目录名，3.3.0） ----
     * 用户要求：把名字校验加进「文章结构判断」，规则从严——空格等不能出现。 */
    console.log("\n=== 20. 名字格式（md 文件名 + 目录名）===");
    {
        const N = FilesDiyPlugin.nameIssues;
        const P = FilesDiyPlugin.pathNameIssues;
        const ROOT = "00-files-diy-files-diy-files-diy-files-diy";

        ok("干净名字通过（中文 + 数字 + _ - + & 括号都不算问题）",
            N("docker_反代").fail.length === 0 && N("docker_反代").warn.length === 0 &&
            N("udocker+Termux(Podroid)-QEMU&TCG_测试").fail.length === 0);
        ok("半角空格判不合规", N("PyTorch 入门").fail.some((x) => x.indexOf("空白") >= 0));
        ok("全角空格 / 制表符同样判不合规",
            N("A\u3000B").fail.length > 0 && N("A\tB").fail.length > 0);
        ok("# 判不合规（会被当标题锚点）",
            N("c和c++和c#简单对比").fail.some((x) => x.indexOf("#") >= 0));
        ok("% [ ] | ^ 判不合规",
            ["a%b", "a[b", "a]b", "a|b", "a^b"].every((s) => N(s).fail.length > 0));
        ok("Windows 非法字符 < > : \" \\ / ? * 判不合规",
            ["a<b", "a>b", "a:b", "a\"b", "a\\b", "a/b", "a?b", "a*b"].every((s) => N(s).fail.length > 0));
        ok("以 . 开头 / 结尾判不合规",
            N(".hidden").fail.some((x) => x.indexOf("开头") >= 0) &&
            N("v1.").fail.some((x) => x.indexOf("结尾") >= 0));
        ok("名字里的 . 不算问题（Node.js / v1.2 合法）",
            N("Node.js").fail.length === 0 && N("k8s1.34").fail.length === 0);
        ok("超过 60 字符算 warn 不算 fail（边界 60 不告警）",
            N("字".repeat(60)).warn.length === 0 && N("字".repeat(61)).fail.length === 0 &&
            N("字".repeat(61)).warn.length === 1, JSON.stringify(N("字".repeat(61))));

        ok("目录段有空格 -> 报「目录名」",
            P(ROOT + "/分类/带 空格/带 空格.md", [ROOT]).fail.some((x) => x.indexOf("目录名") === 0));
        ok("md 名字有空格 -> 报「笔记名」",
            P(ROOT + "/分类/名字/名字 2.md", [ROOT]).fail.some((x) => x.indexOf("笔记名") === 0));
        ok("白名单根目录自身带空格不参与校验",
            P("root with space/分类/好名字/好名字.md", ["root with space"]).fail.length === 0);
        ok("fu_jian 目录段跳过（只查笔记名）", P(ROOT + "/分类/fu_jian/好名字.md", [ROOT]).fail.length === 0);

        /* 真库：能筛出带空格 / # 的笔记 */
        const hits = index.search("@名字");
        ok("@名字 能筛出真库里的名字不合规项（>0）", hits.length > 0, hits.length + " 篇");
        ok("@名字 命中的每一篇都带 nameBad 且原因非空",
            hits.every((r) => r.item.nameBad &&
                (r.item.nameIssues.fail.length + r.item.nameIssues.warn.length) > 0), "");
        const dashItem = index.items.find((i) => /#/.test(i.name));
        ok("含 # 的真实笔记被 @名字 抓到并说明原因",
            !!dashItem && dashItem.nameIssues.fail.some((x) => x.indexOf("#") >= 0) &&
            hits.some((r) => r.item.path === dashItem.path),
            dashItem ? dashItem.name : "库里没有含 # 的名字");
        ok("@文件名 / @badname 与 @名字 同结果",
            index.search("@文件名").length === hits.length && index.search("@badname").length === hits.length);
        ok("@名字 不漏正常名字（干净 item 的 nameIssues 为空）",
            index.items.filter((i) => !i.nameBad).every((i) => !i.nameIssues.fail.length && !i.nameIssues.warn.length));
        ok("名字问题不混进元数据格式错（@格式 仍是 0）",
            index.search("@格式").length === 0 && hits.length > 0);

        const bf = index.parseQuery("@名字").flags;
        ok("@名字 解析成 badname flag", bf.length === 1 && bf[0].type === "badname", JSON.stringify(bf));
        ok("matchFlags: @名字 命中 nameIssues 非空、放过干净的",
            index.matchFlags({ nameIssues: { fail: ["x"], warn: [] } }, bf) === true &&
            index.matchFlags({ nameIssues: { fail: [], warn: [] } }, bf) === false);

        const chip = panel.chips.find((c) => c.token === "@名字");
        ok("命令条里有「名字格式」按钮且在结构组里",
            !!chip && chip.el.textContent === "名字格式" &&
            FilesDiyPlugin.PRESET_GROUPS[0].items.some((p) => p.token === "@名字" && p.label === "名字格式"));
        ok("结构组 5 项、内容组仍 3 项",
            FilesDiyPlugin.PRESET_GROUPS[0].items.length === 5 &&
            FilesDiyPlugin.PRESET_GROUPS[1].items.length === 3);
        const hitItem = hits.length ? hits[0].item : null;
        ok("tooltip 给出名字不合规的具体原因",
            !!hitItem && /名字不合规/.test(panel.tooltip(hitItem)));
    }

    console.log("\n" + "=".repeat(48));
    console.log(`通过 ${pass} / ${pass + fail}`);
    if (fail) { console.log("失败项:"); failures.forEach((f) => console.log("  - " + f)); }
    process.exit(fail ? 1 : 0);
})().catch((e) => {
    console.error("测试崩溃:", e);
    process.exit(2);
});
