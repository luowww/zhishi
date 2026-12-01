# Skill 3：带自己路由 + 数据目录的插件（术语表 CRUD）

**目标**：插件拥有自己的 REST 接口（增删查）和**自己的持久化数据**，升级不丢、卸载不丢，不碰主库。

**用到的面**：`api.route` + `api.data_dir` + `api.tool`（`api.py:42-74`）

> 这是"正经插件"的标准形态：主程序只给你一个目录 `storage/plugins/<id>/data/`，其余你自己安排（`api.py:42-52`）。
> 官方建议：**别往主库加表**（没有迁移机制，见 `docs/插件能力清单.md` 5.3）。english 插件也是这么干的——卷子元数据落 `storage/plugins/english/papers/*.json`（`english/papers.py:7-11`）。

---

## 1. 目录结构

```
backend/tests_plugins/glossary/
├── plugin.json
└── main.py
```

运行时插件自己会创建：

```
backend/storage/plugins/glossary/
├── data/
│   └── glossary.json      ← api.data_dir，升级/卸载都不动
├── plugin.json
└── main.py
```

## 2. `plugin.json`

```json
{
  "id": "glossary",
  "name": "术语表",
  "version": "0.1.0",
  "api_version": "1",
  "entry": "main.py",
  "description": "给资料维护一份术语表，Tina 可以查；数据存在插件自己的目录里",
  "official": false,
  "permissions": []
}
```

## 3. `main.py`（整份可跑）

```python
"""带自己路由 + 数据目录的插件：一份术语表的 CRUD。

设计要点：
- 数据写 `api.data_dir`（= storage/plugins/glossary/data），安装/升级/卸载都不动
  （api.py:42-52；external.py:623-632,800-811）；
- 写文件用「临时文件 + os.replace」原子替换，避免半个 JSON；
- 单进程多线程（FastAPI 线程池 + 可能的并发请求）所以要加锁；
- 不要 `from __future__ import annotations`（工具函数要给 tina 读真实类型）。
"""

import json
import os
import threading
from pathlib import Path
from typing import Optional

from pydantic import BaseModel

PLUGIN = {
    "id": "glossary",
    "name": "术语表",
    "description": "给资料维护一份术语表，Tina 可以查",
}

_lock = threading.Lock()
_data_file: Optional[Path] = None   # register() 里赋值


# ---- 存储层（插件自己的小 JSON，不用数据库） ----

def _path() -> Path:
    if _data_file is None:                      # 理论上不会发生：register 一定先跑
        raise RuntimeError("插件还没初始化（register 未执行）")
    return _data_file


def _load() -> dict:
    p = _path()
    if not p.is_file():
        return {}
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return {}
    return data if isinstance(data, dict) else {}


def _save(data: dict) -> None:
    p = _path()
    p.parent.mkdir(parents=True, exist_ok=True)  # api.data_dir 会建目录，这里再兜一层
    tmp = p.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, p)                          # 原子替换


# ---- 接口 ----

class TermIn(BaseModel):
    term: str
    definition: str = ""
    source: str = ""        # 出处：文档 id / 书名 / 页码，随你


def list_terms() -> dict:
    """GET /api/v1/plugins/glossary/terms"""
    data = _load()
    items = [{"term": k, **v} for k, v in sorted(data.items())]
    return {"terms": items, "total": len(items)}


def upsert_term(body: TermIn) -> dict:
    """POST /api/v1/plugins/glossary/terms（幂等：同一个 term 覆盖）"""
    term = (body.term or "").strip()
    if not term:
        return {"ok": False, "error": "term 不能为空"}
    with _lock:
        data = _load()
        data[term] = {"definition": body.definition, "source": body.source}
        _save(data)
    return {"ok": True, "term": term, "total": len(data)}


def get_term(term: str) -> dict:
    """GET /api/v1/plugins/glossary/terms/{term}"""
    data = _load()
    item = data.get(term)
    if item is None:
        return {"found": False, "term": term}
    return {"found": True, "term": term, **item}


def delete_term(term: str) -> dict:
    """DELETE /api/v1/plugins/glossary/terms/{term}"""
    with _lock:
        data = _load()
        existed = data.pop(term, None) is not None
        if existed:
            _save(data)
    return {"ok": True, "removed": existed, "term": term}


# ---- 工具（让 Tina 能查） ----

def lookup_glossary(term: str) -> str:
    """查术语表里某个术语的释义。

    Args:
        term: 术语名称，例如「光合作用」
    """
    data = _load()
    item = data.get(term.strip())
    if item is None:
        # 模糊兜底：包含匹配，命中就列出候选，让模型自己选
        hits = [k for k in data if term.strip() and term.strip() in k]
        if not hits:
            return f"术语表里没有「{term}」。"
        return "没找到精确匹配，相近的有：" + "、".join(hits[:10])
    line = f"{term}：{item.get('definition') or '（暂无释义）'}"
    if item.get("source"):
        line += f"（出处：{item['source']}）"
    return line


def list_glossary_terms() -> str:
    """列出术语表里所有术语名（不含释义），用来判断该查哪些。"""
    terms = sorted(_load())
    if not terms:
        return "术语表还是空的。"
    return f"共 {len(terms)} 条：" + "、".join(terms[:50])


def register(api) -> None:
    global _data_file
    # data_dir 属性会自动 mkdir；安装/升级/卸载都不动它
    _data_file = api.data_dir / "glossary.json"

    api.route("/terms", list_terms)
    api.route("/terms", upsert_term, methods=("POST",))
    api.route("/terms/{term}", get_term)
    api.route("/terms/{term}", delete_term, methods=("DELETE",))

    api.tool(lookup_glossary)
    api.tool(list_glossary_terms)

    api.prompt_section(
        "用户问某个术语是什么意思时，先调 lookup_glossary；"
        "不确定术语表里有哪些词，先调 list_glossary_terms。查不到就直说，不要编。"
    )
```

## 4. 安装 + 验证

```bash
curl -c cookies.txt -X POST http://127.0.0.1:8000/api/v1/auth/login \
  -H "Content-Type: application/json" -d '{"username":"admin","password":"你的密码"}'

curl -b cookies.txt -X POST http://127.0.0.1:8000/api/v1/system/plugins/install \
  -H "Content-Type: application/json" -d '{"path":"tests_plugins/glossary"}'
```

```bash
# 写一条
curl -b cookies.txt -X POST http://127.0.0.1:8000/api/v1/plugins/glossary/terms \
  -H "Content-Type: application/json" \
  -d '{"term":"光合作用","definition":"植物用光能合成有机物","source":"生物必修一 P54"}'
# → {"ok":true,"term":"光合作用","total":1}

# 读
curl -b cookies.txt http://127.0.0.1:8000/api/v1/plugins/glossary/terms
# → {"terms":[{"term":"光合作用","definition":"...","source":"..."}],"total":1}

# 数据落在哪
curl -b cookies.txt http://127.0.0.1:8000/api/v1/system/plugins \
  | python -c "import json,sys;d=json.load(sys.stdin);print([p['data_dir'] for p in d['external'] if p['plugin_id']=='glossary'])"
# → ['.../storage/plugins/glossary/data']
```

**升级不丢数据**：把 `plugin.json` 的 `version` 改成 `0.1.1`，重新安装同一个目录 → 旧版本进 `<id>.bak`，`data/` 搬到新目录（`external.py:623-632`），术语表还在。

**卸载也不丢**：`DELETE /api/v1/system/plugins/glossary` 只删代码，`data/` 保留（`external.py:800-809`），重新装回来数据还在。

## 5. 限制

| 限制 | 说明 | 依据 |
|---|---|---|
| 不能建主库表 | `init_db()` 只扫 `src.models`，插件没位置；也没有迁移框架 | `core/database.py:268-281`（关键 `:275`） |
| 并发写要自己加锁 | 插件跑在主进程里，多线程 + SQLite/文件都可能撞 | 本 skill 用 `threading.Lock` + 原子替换 |
| 卸载**不清理** `<id>.bak` | 升级过的插件卸载后旧代码副本还在（占空间） | `external.py:787-827` 无删 bak 逻辑 |
| 卸载不清 `data/` | 是特性不是 bug，但用户会以为"没删干净" | `external.py:800-809` |
| 路由必须自己写鉴权？ | **不用**：`/api/v1` 中间件统一鉴权（未登录 401、写操作校验同源） | `main.py:85-117` |
| 没有设置页 | 用户改配置只能调你自己的接口或改文件 | `docs/插件能力清单.md` 5.2 |
| 大文件/大量数据 | `data/` 是普通目录，但**别塞几十万行 JSON**（每次全量读写） | — |

## 6. 和 skill 2 组合

把术语表接到题面上（让做题时能看到相关术语）：

```python
def attach_glossary(payload: dict) -> dict:
    """钩子：题干里出现术语表里的词，就挂一张词典卡（dict 键）。"""
    data = _load()
    stem = str(payload.get("stem") or "")
    for term, item in data.items():
        if term and term in stem:
            return _add_extension(payload, {"dict": {
                "word": term,
                "meanings": [item.get("definition") or ""],
            }})
    return payload

def register(api):
    ...
    api.on("question.presented", attach_glossary)
```

`_add_extension` 的实现见 [`02-extensions-renderer.md`](./02-extensions-renderer.md) 第 4 节。
