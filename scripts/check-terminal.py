#!/usr/bin/env python3
"""
用 pyte 回放 LiCoding 的终端原始输出，检查流式渲染是否在滚动历史里留下重复内容。

用法：
  python3 scripts/check-terminal.py RAW COLS ROWS [--resize-to ROWS2] MARKER [MARKER ...]

  RAW          expect 录下的终端原始输出
  --resize-to  原始输出中的 "@@RESIZE@@" 处把模拟终端改为 ROWS2 行（测试窗口缩小）
  MARKER       需要“恰好出现 1 次”的文本

输出一行结果；全部达标时退出码为 0。
达标条件：每个 MARKER 恰好出现 1 次；每一帧动态区高度 ≤ 终端行数 − 1；没有进入 Ink 的全屏重画分支。

依赖：pip install pyte
"""
import re
import sys

import pyte

RESIZE_MARK = "@@RESIZE@@"


def main() -> int:
    args = sys.argv[1:]
    raw_path, cols, rows = args[0], int(args[1]), int(args[2])
    rest = args[3:]
    resize_to = None
    if rest[:1] == ["--resize-to"]:
        resize_to, rest = int(rest[1]), rest[2:]
    markers = rest

    raw = open(raw_path, "rb").read().decode("utf-8", "replace")
    # LICODING_DEBUG_TTY 录下的是程序写出的原始字节（换行是 \n）；真实终端驱动默认开启 ONLCR，
    # 会把 \n 转成 \r\n 再显示。expect 录到的是转换之后的内容。没有 \r\n 时按 ONLCR 补上，回放结果才和屏幕一致
    if "\r\n" not in raw:
        raw = raw.replace("\n", "\r\n")
    screen = pyte.HistoryScreen(cols, rows, history=1_000_000, ratio=0.5)
    stream = pyte.Stream(screen)
    if resize_to is not None and RESIZE_MARK in raw:
        before, after = raw.split(RESIZE_MARK, 1)
        stream.feed(before)
        # pyte 缩小时会直接丢掉顶部的行；真实终端会把它们推进滚动历史。这里先手动放进历史，模拟真实行为
        for y in range(max(0, rows - resize_to)):
            screen.history.top.append(screen.buffer[y].copy())
        screen.resize(resize_to, cols)
        stream.feed(after)
    else:
        stream.feed(raw.replace(RESIZE_MARK, ""))

    lines = ["".join(line[x].data if x in line else " " for x in range(cols)) for line in screen.history.top]
    lines += list(screen.display)
    # 去掉每行的 "● " 前缀和缩进再拼接：被按宽度切开的长段落可以拼回原文，标记跨行也能统计到
    joined = "".join(re.sub(r"^[●\s]+", "", l).rstrip() for l in lines)

    counts = {m: joined.count(m) for m in markers}

    # 帧高度：Ink 擦除上一帧时写出 (ESC[2K ESC[1A) × 高度，取最长的一串
    runs = [len(m.group()) // len("\x1b[2K\x1b[1A") for m in re.finditer(r"(?:\x1b\[2K\x1b\[1A)+", raw)]
    max_frame = max(runs, default=0)
    # 全屏分支：Ink 会用绝对定位（光标回到左上角）
    fullscreen = len(re.findall(r"\x1b\[(?:1;1)?H", raw))
    frames = raw.count("\x1b[?2026h")

    limit_rows = min(rows, resize_to) if resize_to else rows
    ok = all(c == 1 for c in counts.values()) and max_frame <= limit_rows - 1 and fullscreen == 0
    detail = " ".join(f"{m}={c}" for m, c in counts.items())
    print(f"{'PASS' if ok else 'FAIL'} | {detail} | 最大帧高={max_frame} | 全屏重画={fullscreen} | 帧数={frames}")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
