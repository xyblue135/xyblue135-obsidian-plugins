/*
 * 冒烟：用「真实的 data.json + 真实的库」完整走一遍插件加载。
 *
 * 为什么单独一个脚本：离线测试用的是默认设置，而 Obsidian 里用的是
 * 你盘上的 data.json（里面是 whitelist / expandedDirs 这些老值）。
 * 3.0.0 新增了 6 个 token 键，必须确认「老 data.json + 新代码」不会让 onload 抛错
 * —— 抛了就是重启后整个面板白屏，而这种事在测试里看不见。
 *
 * 运行：node test/smoke-real-vault.js
 */
"use strict";
const fs = require("fs");
const path = require("path");
const Module = require("module");
const harness = require("./harness");

global.window = global;
global.document = { createElement: () => ({}), head: { appendChild() { } } };
require("../lib/pinyin.js");

const origLoad = Module._load;
Module._load = function (request) {
    if (request === "obsidian") return harness;
    return origLoad.apply(this, arguments);
};

const FilesDiyPlugin = require("../main.js");
const ROOT = "00-files-diy-files-diy-files-diy-files-diy";

let pass = 0, fail = 0;
function ok(name, cond, detail) {
    if (cond) { pass++; console.log("  ✓ " + name + (detail ? "  " + detail : "")); }
    else { fail++; console.log("  ✗ " + name + "  " + (detail || "")); }
}

(async function main() {
    const dataPath = path.join(__dirname, "..", "data.json");
    const saved = JSON.parse(fs.readFileSync(dataPath, "utf8"));
    console.log("\n=== 用真实 data.json 加载（" + Object.keys(saved).length + " 个键）===");

    const vault = new harness.FakeVault(ROOT);
    const app = {
        vault,
        metadataCache: new harness.FakeMetadataCache(vault),
        workspace: {
            getLastOpenFiles: () => [], onLayoutReady: () => { },
            getLeavesOfType: () => [], getLeftLeaf: () => null,
            revealLeaf: () => { }, detachLeavesOfType: () => { }, openLinkText: () => { },
        },
    };

    const plugin = new FilesDiyPlugin(app, { dir: "plugins/00_xyblue135-files-diy" });
    plugin.loadData = async () => JSON.parse(JSON.stringify(saved));   // ← 盘上那份
    plugin.saveData = async () => { };

    let err = null;
    try { await plugin.onload(); } catch (e) { err = e; }
    ok("onload 不抛错", !err, err ? (err && err.message) : "");

    if (err) { console.log("\n通过 " + pass + " / " + (pass + fail)); process.exit(1); }

    /* 1. 老的 data.json 值要被保留，缺的新键要补默认值 */
    ok("whitelist 保留盘上的值",
        JSON.stringify(plugin.settings.whitelist) === JSON.stringify(saved.whitelist),
        JSON.stringify(plugin.settings.whitelist));
    ok("盘上没有的 token 键补上了默认值",
        plugin.settings.tokenCountEnabled === true &&
        plugin.settings.tokenDebounceMs === 5000 &&
        plugin.settings.tokenUnifiedFactor === 0.55,
        "tokenCountEnabled=" + plugin.settings.tokenCountEnabled +
        " debounce=" + plugin.settings.tokenDebounceMs +
        " factor=" + plugin.settings.tokenUnifiedFactor);
    ok("老键一个没丢",
        Object.keys(saved).every((k) => plugin.settings[k] !== undefined),
        Object.keys(saved).filter((k) => plugin.settings[k] === undefined).join(",") || "全在");

    /* 2. 真库建索引 */
    const index = plugin.index;
    index.build();
    const items = index.items;
    ok("索引篇数 = 768（含 12-10 之后新建的 2 篇）", items.length === 768, "实际 " + items.length);

    /* 3. 用 JS 侧格式规则复算，和 pyyaml 体检对账 */
    const sum = { missing: 0, empty: 0, fail: 0, warn: 0 };
    for (const it of items) {
        const f = it.format || { missing: [], empty: [], fail: [], warn: [] };
        sum.missing += f.missing.length;
        sum.empty += f.empty.length;
        sum.fail += f.fail.length;
        sum.warn += f.warn.length;
    }
    ok("格式错 fail = 0（与 pyyaml 一致）", sum.fail === 0, JSON.stringify(sum));
    ok("缺键 missing = 0", sum.missing === 0, "missing=" + sum.missing);
    ok("空值 empty = 146（126 + 新建笔记的 10 个空 AI 键 × 2）", sum.empty === 146, "empty=" + sum.empty);
    ok("超长 warn = 25", sum.warn === 25, "warn=" + sum.warn);
    ok("每篇都带 format 字段", items.every((i) => i.format), "");

    /* 4. 面板筛选：@缺键 / @格式 应与上面数字自洽 */
    const nokey = index.search("@缺键").length;
    const bad = index.search("@格式").length;
    ok("@缺键 篇数 = 24（22 + 新建 2 篇）", nokey === 24, "实际 " + nokey);
    ok("@格式 筛出 0 篇", bad === 0, "实际 " + bad);

    /* 未知键：真库里就两条真实遗留 ——
     *   修改显卡型号…md 的 `visibilit`（正确键 visibility 也在，正向校验查不出来）
     *   山药肉泥蒸蛋汤…md 的 `source` / `triage`（外来模板写的）
     * 这两个键清掉后这条会变成 0，届时改断言。 */
    const unk = index.search("@未知键");
    const unkKeys = unk.reduce((a, r) => a.concat(r.item.format.unknown.map((x) => x.key)), []);
    ok("@未知键 命中 2 篇 / 3 个键（visibilit + source + triage）",
        unk.length === 2 && unkKeys.sort().join(",") === "source,triage,visibilit",
        unk.length + " 篇 · " + unkKeys.join(","));
    /* 结构体检：库里约定每篇都是「名字/名字.md」，@异名 应当为 0 */
    const split = index.search("@异名").length;
    const same = index.search("@同名").length;
    ok("@异名 为 0 篇、@同名 等于总篇数（文件名与文件夹名一一对上）",
        split === 0 && same === items.length, split + " / " + same);

    console.log("\n通过 " + pass + " / " + (pass + fail));
    process.exit(fail ? 1 : 0);
})();
