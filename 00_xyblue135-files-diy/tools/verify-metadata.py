# -*- coding: utf-8 -*-
"""全库元数据体检（只读）

用真 pyyaml 解析每一篇 frontmatter，回答四个问题：
  1) 有多少篇 YAML 解析失败（冒号缺空格之类）
  2) AI_freshness 里还有没有带灯的（🟢🔴🟡⚪）
  3) AI_tags 还有没有写成 [] 的
  4) 14 个模板键的缺失 / 空值分布

用法：python verify-metadata.py
"""
import os
import re
import sys

import yaml

VAULT = r"D:\2document\obsidian_data"
ROOT = os.path.join(VAULT, "00-files-diy-files-diy-files-diy-files-diy")

KEYS = [
    "status", "visibility", "updated", "token_count",
    "AI_last_verified", "AI_title", "AI_tags", "AI_freshness",
    "AI_technical_depth", "AI_freshness_note",
    "AI_summary_short", "AI_summary_long", "AI_take", "AI_qa",
]
LAMP = re.compile("[\U0001F300-\U0001FAFF\u2600-\u27BF]")
FM_RE = re.compile(r"^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)")


def main():
    total = 0
    bad_yaml = []
    lamp = []
    tags_array = []
    missing = {}
    empty = {}
    for dirpath, dirnames, filenames in os.walk(ROOT):
        dirnames[:] = [d for d in dirnames if d not in ("fu_jian", ".git")]
        for name in filenames:
            if not name.lower().endswith(".md"):
                continue
            path = os.path.join(dirpath, name)
            total += 1
            with open(path, "r", encoding="utf-8", newline="") as f:
                text = f.read()
            m = FM_RE.match(text)
            rel = os.path.relpath(path, ROOT)
            if not m:
                bad_yaml.append((rel, "无 frontmatter"))
                continue
            try:
                fm = yaml.safe_load(m.group(1)) or {}
            except Exception as e:
                bad_yaml.append((rel, str(e).splitlines()[0][:80]))
                continue
            if not isinstance(fm, dict):
                bad_yaml.append((rel, "frontmatter 不是映射"))
                continue
            fresh = fm.get("AI_freshness")
            if isinstance(fresh, str) and LAMP.search(fresh):
                lamp.append((rel, fresh))
            tags = fm.get("AI_tags")
            if isinstance(tags, list) and not tags:
                tags_array.append(rel)
            for k in KEYS:
                if k not in fm:
                    missing[k] = missing.get(k, 0) + 1
                elif fm[k] in (None, "", []):
                    empty[k] = empty.get(k, 0) + 1

    print("扫描 %d 篇" % total)
    print("YAML 坏：%d 篇" % len(bad_yaml))
    for rel, why in bad_yaml[:20]:
        print("   - " + rel + "  (" + why + ")")
    print("AI_freshness 带灯：%d 篇" % len(lamp))
    for rel, v in lamp[:10]:
        print("   - " + rel + "  [" + v + "]")
    print("AI_tags 空数组（[]）：%d 篇" % len(tags_array))
    for rel in tags_array[:10]:
        print("   - " + rel)
    print("缺键（键 -> 篇数）：", {k: v for k, v in missing.items() if v} or "无")
    print("空值（键 -> 篇数）：", {k: v for k, v in empty.items() if v} or "无")

    ok = not bad_yaml and not lamp and not tags_array and not missing
    print()
    print("结论：" + ("PASS" if ok else "FAIL"))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
