"""英语插件给 Tina 的工具。

不要加 ``from __future__ import annotations``：Tina 用 ``inspect`` 读真实类型生成
JSON Schema，推迟求值会把 ``str`` 变成字符串，参数会被当成 object（见
``tools/chat_tools.py`` 顶部的说明）。
"""

from . import papers
from .dict import lookup


def lookup_word(word: str) -> str:
    """查一个英文单词的音标和中文释义。只查单个词，不要传整句或中文。

    Args:
        word: 要查的英文单词，例如 abandon
    """
    word = (word or "").strip()
    if not word:
        return "请给一个英文单词。"
    data = lookup(word)
    if not data:
        return f"没查到 {word} 的释义（可以让学生换个词形，比如原形）。"
    phonetic = str(data.get("phonetic") or "").strip()
    meanings = [str(m) for m in (data.get("meanings") or []) if str(m).strip()]
    head = f"{word} {phonetic}".strip()
    body = "；".join(meanings) or "（只有音标，没拿到中文释义）"
    return f"{head}\n{body}"


def list_english_papers() -> str:
    """列出用户上传过的英语卷子（卷面文档、听力段数、卷子 id）。"""
    items = papers.list_papers()
    if not items:
        return "还没有上传过英语卷子。可以在「英语卷子」页上传卷面 PDF/图片和听力音频。"
    lines = [
        f'- {item["title"]} | paper_id="{item["paper_id"]}" | 听力 {item["audio_count"]} 段'
        for item in items
    ]
    return "英语卷子：\n" + "\n".join(lines)
