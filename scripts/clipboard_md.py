#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
clipboard_md.py — 通用 Windows 剪贴板 Markdown 读取助手
-----------------------------------------------------------------------------
适用场景：目标客户端不是 Electron/Chromium（无法开 CDP 调试端口），但回复
操作栏有「复制 / Copy reply / Copy」按钮，点击后会把**原始 Markdown**写入
系统剪贴板。此模块提供：

  - read_clipboard_text()  / write_clipboard_text(text)  读写 CF_UNICODETEXT
  - copy_markdown_via_button(click_button, timeout=3.0)  点击复制按钮 → 轮询剪贴板
    → 读取 Markdown → 恢复原剪贴板内容（不破坏用户剪贴板）
  - CLI：python clipboard_md.py read
         python clipboard_md.py write <file.txt>
         python clipboard_md.py roundtrip-test

配合 uiautomation / pywinauto 使用示例（伪代码）：

    import uiautomation as auto
    from clipboard_md import copy_markdown_via_button

    btn = auto.ButtonControl(Name="Copy reply")          # 取最新回复的操作栏按钮
    md = copy_markdown_via_button(lambda: btn.Click(), timeout=3.0)
    # md 即原始 Markdown（标题/加粗/列表/代码块/表格完整保留）

仅依赖 Python 标准库（ctypes），Windows 专用。
"""
from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import sys
import time

CF_UNICODETEXT = 13
GMEM_MOVEABLE = 0x0002

user32 = ctypes.windll.user32
kernel32 = ctypes.windll.kernel32

user32.OpenClipboard.argtypes = [ctypes.c_void_p]
user32.OpenClipboard.restype = wt.BOOL
user32.CloseClipboard.restype = wt.BOOL
user32.EmptyClipboard.restype = wt.BOOL
user32.GetClipboardData.argtypes = [ctypes.c_uint]
user32.GetClipboardData.restype = ctypes.c_void_p
user32.SetClipboardData.argtypes = [ctypes.c_uint, ctypes.c_void_p]
user32.SetClipboardData.restype = ctypes.c_void_p
kernel32.GlobalLock.argtypes = [ctypes.c_void_p]
kernel32.GlobalLock.restype = ctypes.c_void_p
kernel32.GlobalUnlock.argtypes = [ctypes.c_void_p]
kernel32.GlobalUnlock.restype = wt.BOOL
kernel32.GlobalAlloc.argtypes = [ctypes.c_uint, ctypes.c_size_t]
kernel32.GlobalAlloc.restype = ctypes.c_void_p


def _open_clipboard(retries: int = 25, delay: float = 0.04) -> bool:
    for _ in range(retries):
        try:
            if user32.OpenClipboard(None):
                return True
        except Exception:
            pass
        time.sleep(delay)
    return False


def read_clipboard_text():
    """返回剪贴板中的 Unicode 文本；不可用或非文本时返回 None。"""
    if not _open_clipboard():
        return None
    try:
        h = user32.GetClipboardData(CF_UNICODETEXT)
        if not h:
            return None
        ptr = kernel32.GlobalLock(ctypes.c_void_p(h))
        if not ptr:
            return None
        try:
            return ctypes.wstring_at(ptr)
        finally:
            kernel32.GlobalUnlock(ctypes.c_void_p(h))
    except Exception:
        return None
    finally:
        try:
            user32.CloseClipboard()
        except Exception:
            pass


def write_clipboard_text(text) -> bool:
    """把文本写入剪贴板（覆盖原内容）。"""
    data = (str(text) + "\0").encode("utf-16-le")
    if not _open_clipboard():
        return False
    try:
        user32.EmptyClipboard()
        h = kernel32.GlobalAlloc(GMEM_MOVEABLE, len(data))
        if not h:
            return False
        ptr = kernel32.GlobalLock(ctypes.c_void_p(h))
        if not ptr:
            return False
        try:
            ctypes.memmove(ptr, data, len(data))
        finally:
            kernel32.GlobalUnlock(ctypes.c_void_p(h))
        return bool(user32.SetClipboardData(CF_UNICODETEXT, ctypes.c_void_p(h)))
    except Exception:
        return False
    finally:
        try:
            user32.CloseClipboard()
        except Exception:
            pass


def copy_markdown_via_button(click_button, timeout: float = 3.0, poll: float = 0.12):
    """点击客户端的「复制回复」按钮，读取原始 Markdown，并恢复原剪贴板内容。

    click_button: 无参可调用对象，执行实际点击（例如 lambda: btn.Click()）。
    返回 Markdown 字符串；失败返回 ""。
    """
    old = read_clipboard_text()
    try:
        click_button()
    except Exception:
        return ""
    deadline = time.time() + max(0.2, float(timeout))
    text = ""
    while time.time() < deadline:
        cur = read_clipboard_text()
        if cur and cur.strip() and cur != old:
            text = cur.strip()
            break
        time.sleep(poll)
    if old is not None:
        try:
            write_clipboard_text(old)
        except Exception:
            pass
    return text


def _main(argv):
    if len(argv) < 2 or argv[1] in ("-h", "--help"):
        print(__doc__)
        return 0
    cmd = argv[1]
    if cmd == "read":
        t = read_clipboard_text()
        sys.stdout.write((t or "") + "\n")
        return 0
    if cmd == "write":
        if len(argv) < 3:
            print("usage: clipboard_md.py write <file>", file=sys.stderr)
            return 2
        with open(argv[2], "r", encoding="utf-8") as f:
            data = f.read()
        print("write_ok=", write_clipboard_text(data))
        return 0
    if cmd == "roundtrip-test":
        sample = "# 标题\n\n**加粗** 与 `code`\n\n```python\nprint('hi')\n```\n"
        old = read_clipboard_text()
        ok = write_clipboard_text(sample)
        back = read_clipboard_text()
        if old is not None:
            write_clipboard_text(old)
        print("write_ok=", ok, "roundtrip=", back == sample, "len=", len(back or ""))
        return 0 if ok and back == sample else 1
    print("unknown command: " + cmd, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(_main(sys.argv))
