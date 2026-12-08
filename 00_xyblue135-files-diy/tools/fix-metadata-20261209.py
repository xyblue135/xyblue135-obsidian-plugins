# -*- coding: utf-8 -*-
"""2026-12-09 元数据修复（一次性脚本，保留做审计）

三件事，全都只改 frontmatter 里的那一行，正文一个字节都不动：
  1) AI_freshness:可用  ->  AI_freshness: 可用
     冒号后缺空格，js-yaml 视为非法，整段 frontmatter 解析失败，
     于是在 Obsidian 里这篇笔记的 status/visibility/AI_* 全部读不到。
  2) AI_freshness: 🟢 仍可用  ->  AI_freshness: 仍可用
     值里不许带灯，灯由面板按三档自己画。
  3) AI_tags: []  ->  AI_tags:
     空数组在属性面板里显示成空行、List 编辑器容易点出多余项；空标量最省事。

用法：
  python fix-metadata-20261209.py            # 只统计，不改
  python fix-metadata-20261209.py --apply    # 备份后落盘
"""
import os
import re
import shutil
import sys

VAULT = r"D:\2document\obsidian_data"
ROOT = os.path.join(VAULT, "00-files-diy-files-diy-files-diy-files-diy")
BACKUP = os.path.join(VAULT, "backup", "20261209-metadata-fix")

EMOJI = "🟢🔴🟡⚪✅❌⚠️"

LAMP_RE = re.compile(r"^(\s*AI_freshness:)\s*([" + EMOJI + r"])\s*(.*)$")
NOSPACE_RE = re.compile(r"^(\s*AI_freshness:)([^\s].*)$")
TAGS_EMPTY_RE = re.compile(r"^(\s*AI_tags:)\s*\[\]\s*$")


def fix_text(text):
    """返回 (新文本, 改动列表)"""
    out = []
    changes = []
    for i, line in enumerate(text.splitlines(keepends=True)):
        body = line.rstrip("\r\n")
        eol = line[len(body):]
        new = body
        m = LAMP_RE.match(body)
        if m:
            val = m.group(3).strip()
            new = m.group(1) + (" " + val if val else "")
            changes.append(("去灯", body, new))
        else:
            m = NOSPACE_RE.match(body)
            if m and not body.startswith("AI_freshness: "):
                new = m.group(1) + " " + m.group(2)
                changes.append(("补空格", body, new))
            else:
                m = TAGS_EMPTY_RE.match(body)
                if m:
                    new = m.group(1)
                    changes.append(("清空数组", body, new))
        out.append(new + eol)
    return "".join(out), changes


def main():
    apply = "--apply" in sys.argv
    touched = 0
    total = 0
    by_kind = {}
    for dirpath, dirnames, filenames in os.walk(ROOT):
        dirnames[:] = [d for d in dirnames if d not in ("fu_jian", ".git")]
        for name in filenames:
            if not name.lower().endswith(".md"):
                continue
            path = os.path.join(dirpath, name)
            total += 1
            with open(path, "r", encoding="utf-8", newline="") as f:
                text = f.read()
            # 只看 frontmatter 段
            m = re.match(r"^(---[ \t]*\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))", text)
            if not m:
                continue
            head, fm, tail = m.group(1), m.group(2), m.group(3)
            rest = text[m.end():]          # frontmatter 之后的正文，必须原样接回去
            new_fm, changes = fix_text(fm)
            if not changes:
                continue
            touched += 1
            for kind, _old, _new in changes:
                by_kind[kind] = by_kind.get(kind, 0) + 1
            rel = os.path.relpath(path, VAULT)
            print(("[改] " if apply else "[待改] ") + rel)
            for kind, old, new in changes:
                print("      " + kind + ": " + old + "  ->  " + new)
            if apply:
                dst = os.path.join(BACKUP, rel)
                os.makedirs(os.path.dirname(dst), exist_ok=True)
                with open(dst, "w", encoding="utf-8", newline="") as f:
                    f.write(text)
                new_text = head + new_fm + tail + rest
                # 保险：正文必须原样接在末尾，且总行数不变（逐行 1:1 替换，不增删行）
                if not new_text.endswith(rest) or (
                    len(new_text.splitlines()) != len(text.splitlines())
                ):
                    raise SystemExit(
                        "校验失败，拒绝落盘：%s（原 %d 行，新 %d 行）"
                        % (rel, len(text.splitlines()), len(new_text.splitlines()))
                    )
                with open(path, "w", encoding="utf-8", newline="") as f:
                    f.write(new_text)
    print()
    print("扫描 %d 篇，命中 %d 篇 %s" % (total, touched, "" if apply else "（未落盘，加 --apply）"))
    print("改动明细：", by_kind or "无")
    if apply and touched:
        print("原文备份在：" + BACKUP)


if __name__ == "__main__":
    main()
