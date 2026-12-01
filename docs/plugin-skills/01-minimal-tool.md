# Skill 1：最小可运行插件（一个接口 + 一个工具 + 一段提示词）

**目标**：装完就能在聊天里让 Tina 用你的工具；顺便验证"插件能加载、路由能访问、工具进了 Agent"。

**用到的面**：`api.route` / `api.tool` / `api.prompt_section`（`backend/src/plugins/api.py:56-95`）

---

## 1. 目录结构

```
backend/tests_plugins/wordcount/
├── plugin.json
└── main.py
```

目录名 `wordcount` **必须**等于 `plugin.json` 的 `id`（`external.py:296-304`）。

## 2. `plugin.json`

```json
{
  "id": "wordcount",
  "name": "词数统计",
  "version": "0.1.0",
  "api_version": "1",
  "entry": "main.py",
  "description": "统计一段英文有多少个单词，给 Tina 一个工具",
  "official": false,
  "permissions": []
}
```

## 3. `main.py`（整份可跑）

```python
"""最小可运行插件：一个接口 + 一个工具 + 一段提示词。

三条硬约束（写错就装不上）：
1. 必须有 PLUGIN 字典，且 PLUGIN["id"] 等于 plugin.json 的 id（external.py:379-393）；
2. 必须有 register(api) 函数；
3. **不要**写 `from __future__ import annotations`——tina 用 inspect.signature
   读真实类型生成 JSON Schema（english/tools.py:3-6 记过这个坑）。
"""

import re

PLUGIN = {
    "id": "wordcount",
    "name": "词数统计",
    "description": "统计一段英文有多少个单词",
}

_WORD_RE = re.compile(r"[A-Za-z][A-Za-z'\-]*")


# ---- 面 1：HTTP 接口 → /api/v1/plugins/wordcount/info ----

def info() -> dict:
    """自检接口：装完先 curl 这个，确认路由挂上了。"""
    return {"plugin": PLUGIN["id"], "ok": True, "version": "0.1.0"}


# ---- 面 2：Tina 工具 → 工具名 wordcount_count_words ----

def count_words(text: str) -> str:
    """统计一段文本里的英文单词数。

    参数说明要写清楚，模型靠这段 docstring 判断什么时候调你。

    Args:
        text: 要统计的文本（可以是一整段英文）
    """
    n = len(_WORD_RE.findall(text or ""))
    return f"这段文本共 {n} 个英文单词。"


# ---- 面 3：提示词片段 → 追加到聊天 Agent 的系统提示词末尾 ----

PROMPT = "用户问「这段有多少词」时调 count_words，不要自己估。"


def register(api) -> None:
    api.route("/info", info)
    api.tool(count_words)
    api.prompt_section(PROMPT)
```

## 4. 安装

```bash
# 0) 登录拿 cookie（/api/v1 全都要登录，main.py:85-117）
curl -c cookies.txt -X POST http://127.0.0.1:8000/api/v1/auth/login \
  -H "Content-Type: application/json" -d '{"username":"admin","password":"你的密码"}'

# 1) 按目录安装（相对路径以 backend/ 为基准，system.py:210-213）
curl -b cookies.txt -X POST http://127.0.0.1:8000/api/v1/system/plugins/install \
  -H "Content-Type: application/json" -d '{"path":"tests_plugins/wordcount"}'
```

## 5. 验证（三步，每步都能定位问题）

```bash
# ① 路由挂上了吗
curl -b cookies.txt http://127.0.0.1:8000/api/v1/plugins/wordcount/info
# → {"plugin":"wordcount","ok":true,"version":"0.1.0"}
```

```bash
# ② 状态里有没有它、工具名对不对
curl -b cookies.txt http://127.0.0.1:8000/api/v1/system/plugins \
  | python -c "import json,sys;d=json.load(sys.stdin);print([p for p in d['external'] if p['plugin_id']=='wordcount'])"
# → enabled=True, routes=['/info'], tools=['wordcount_count_words'], trust='explicit'
```

```
# ③ 聊天里问 Tina：「这段英文有多少词：The quick brown fox jumps over the lazy dog.」
#    → 它会调 wordcount_count_words，而不是自己数
```

## 6. 限制（踩之前先知道）

| 限制 | 说明 | 依据 |
|---|---|---|
| 工具只在**聊天**里可用 | 出题/任务/导师 Agent 拿不到插件工具 | `chat.py:866,884` 是唯一注入点 |
| 新手引导态/危机态**有工具没说明** | `plugin_tools` 只写进 `zhishi_agent.md.j2` | `prompts/chat/zhishi_agent.md.j2:62-64` |
| 改代码后要 `reload` | 外部插件模块会被清掉重载，不用重启进程 | `registry.py:236-237` |
| 工具参数类型要真实 | 别用 `from __future__ import annotations` | `english/tools.py:3-6` |
| 返回**排版好的字符串**最省事 | 模型直接读；返回大 JSON 反而更容易乱 | `english/tools.py:12-28` |

## 7. 下一步

- 想让界面上**出现东西** → [`02-extensions-renderer.md`](./02-extensions-renderer.md)
- 想要自己的增删改查接口和数据目录 → [`03-router-and-data.md`](./03-router-and-data.md)
