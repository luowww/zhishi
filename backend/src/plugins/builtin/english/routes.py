"""英语插件 HTTP 接口：查词 / 批量查词。

试卷是主程序通用资料类型；听力绑定与听力页在 ``listening.py``。
"""

from __future__ import annotations

from pydantic import BaseModel

from .dict import lookup, lookup_many, stats as dict_stats


class DictBatchIn(BaseModel):
    words: list[str] = []


def dict_lookup(word: str = "") -> dict:
    """查一个英文词（音标 + 中文释义）。查不到返回空 dict。"""
    return lookup(word)


def dict_batch(body: DictBatchIn) -> dict:
    """批量查词；一次最多 20 个，命中缓存的不再打网络。"""
    results = lookup_many(body.words, limit=20)
    return {"results": results, "cache": dict_stats()}
