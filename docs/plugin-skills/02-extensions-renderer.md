# Skill 2：挂 extensions 的渲染插件（让界面真的出现东西）

**目标**：题目发给前端前，往 `extensions.<你的id>.dict` 里塞一张词典卡；前端用**内置渲染器**把它画出来。

**用到的面**：`api.on("question.presented", ...)` + `add_extension`（`hooks.py:85-98`）

> 为什么挑 `dict` 键？因为它是**现成的空位**：前端早就实现了 `DictCard`（`EntityExtensions.tsx:225-254`），类型也定义了（`types/index.ts:219-225`），但**全仓没有任何插件产出它**（`add_extension` 只有 english 在用，且只塞 `audio`/`words`/`paper`）。你不需要改前端就能让界面出现新东西。

---

## 1. 目录结构

```
backend/tests_plugins/dictcard/
├── plugin.json
├── main.py
└── words.json        # 自带的离线词表（静态资源放插件目录，跟着代码走）
```

> 约定：**跟着代码发布的静态资源**放插件目录（升级时会被替换）；**用户产生的数据**放 `api.data_dir`（升级/卸载都不动，见 skill 3）。

## 2. `plugin.json`

```json
{
  "id": "dictcard",
  "name": "离线词典卡",
  "version": "0.1.0",
  "api_version": "1",
  "entry": "main.py",
  "description": "命中自带词表的题目，挂一张音标+释义卡片（前端内置渲染器）",
  "official": false,
  "permissions": []
}
```

## 3. `words.json`

```json
{
  "photosynthesis": {
    "phonetic": "/ˌfoʊtoʊˈsɪnθəsɪs/",
    "meanings": ["n. 光合作用"],
    "examples": ["Plants make food through photosynthesis."]
  },
  "enzyme": {
    "phonetic": "/ˈenzaɪm/",
    "meanings": ["n. 酶"],
    "examples": []
  }
}
```

字段对应前端 `EntityDict`：`{word, phonetic?, meanings?: string[], examples?: string[]}`（`frontend/src/types/index.ts:219-225`）。

## 4. `main.py`（整份可跑）

```python
"""挂 extensions 的渲染插件：命中自带词表就挂一张词典卡。

关键点：
- 只往 `extensions.dictcard.dict` 塞**前端认识的键**（audio/words/dict/paper 四选一）；
- 塞别的键不会报错，但**前端会静默丢弃**（EntityExtensions.tsx:555-559）；
- 钩子在请求路径里同步执行，必须毫秒级返回（hooks.py:55-75）——所以这里只查内存字典。
"""

import json
import re
from pathlib import Path

PLUGIN = {
    "id": "dictcard",
    "name": "离线词典卡",
    "description": "命中自带词表的题目，挂一张音标+释义卡片",
}

_WORD_RE = re.compile(r"[A-Za-z][A-Za-z'\-]{2,}")

# 静态资源跟着代码走（升级时被替换）；用户数据才该放 api.data_dir
_WORDS = json.loads((Path(__file__).parent / "words.json").read_text(encoding="utf-8"))


def _add_extension(payload: dict, data: dict) -> dict:
    """外部插件必须写 `from src.xxx import ...`（模块名是 zhishi_plugin_<id>）。

    参考 tests_plugins/hello/main.py:44-53 的写法：拿不到主程序就退化成手写合并。
    """
    try:
        from src.plugins.hooks import add_extension

        return add_extension(payload, PLUGIN["id"], data)
    except ImportError:
        extensions = payload.get("extensions")
        if not isinstance(extensions, dict):
            extensions = {}
        extensions[PLUGIN["id"]] = {**extensions.get(PLUGIN["id"], {}), **data}
        payload["extensions"] = extensions
        return payload


def attach_dict_card(payload: dict) -> dict:
    """钩子：题目要发给前端前，命中词表就挂词典卡。

    注意 payload 的键不统一：题库列表给 `id`，刷题/聊天给 `question_id`，
    这里只用 `stem`，两边都安全。
    """
    if not isinstance(payload, dict):
        return payload

    stem = str(payload.get("stem") or "")
    if not stem:
        return payload

    for raw in _WORD_RE.findall(stem):
        entry = _WORDS.get(raw.lower())
        if not entry:
            continue
        # dict 键是**单个对象**（不是数组），一张卡
        return _add_extension(
            payload,
            {
                "dict": {
                    "word": raw.lower(),
                    "phonetic": entry.get("phonetic"),
                    "meanings": entry.get("meanings") or [],
                    "examples": entry.get("examples") or [],
                }
            },
        )
    return payload


def register(api) -> None:
    api.on("question.presented", attach_dict_card)
```

## 5. 安装 + 验证

```bash
curl -c cookies.txt -X POST http://127.0.0.1:8000/api/v1/auth/login \
  -H "Content-Type: application/json" -d '{"username":"admin","password":"你的密码"}'

curl -b cookies.txt -X POST http://127.0.0.1:8000/api/v1/system/plugins/install \
  -H "Content-Type: application/json" -d '{"path":"tests_plugins/dictcard"}'
```

**验证 1（后端有没有挂上）**：找一个题干含 `photosynthesis` 的题，看接口返回里有没有扩展槽：

```bash
curl -b cookies.txt "http://127.0.0.1:8000/api/v1/questions?document_id=<文档id>" \
  | python -c "import json,sys;d=json.load(sys.stdin);print([q.get('extensions') for q in d['questions'] if q.get('extensions')][:2])"
# → [{'dictcard': {'dict': {'word': 'photosynthesis', ...}}}]
```

**验证 2（前端画不画）**：这三个页面会画（当前工作区）：

| 页面 | 依据 |
|---|---|
| 刷题主页面 | `QuizPage.tsx:1121` |
| 聊天里 `show_question` 卡片 | `ChatQuestionCard.tsx:143` |
| 聊天右侧刷题面板 | `QuizRunnerPanel.tsx:316` |

⚠️ **题库列表页、学习关卡、专项训练页不会画**（`StudyPlanPage.tsx:511`、`TargetedTrainingSessionPage.tsx:350` 直接渲染 `QuizQuestionInput`）。这不是你的 bug，见 `docs/插件能力清单.md` 3.2。

## 6. 限制

| 限制 | 说明 | 依据 |
|---|---|---|
| 只有 4 个键会被画 | `audio` / `words` / `dict` / `paper`；其它键**静默丢弃**（不报错） | `EntityExtensions.tsx:555-559` |
| `dict` 是单张卡，不是列表 | 类型是 `EntityDict`，不是 `EntityDict[]` | `types/index.ts:219-225` |
| 钩子必须快 | 同步内联，无超时；慢钩子直接拖慢题库列表 | `hooks.py:55-75` |
| 钩子抛错会被吞 | 只记 warning，接口不报错——**"没效果"要去看后端日志** | `hooks.py:66-72` |
| 想挂"生词 chip"得给 `dictUrl` | 前端 hover 时才请求，响应格式 `{word, phonetic, meanings[]}` | `lib/englishDict.ts:50-80` |
| 想挂**新键**（chart/video） | 插件作者做不到，必须改前端 | `docs/插件能力清单.md` 3.3 |

## 7. 变体：顺便挂生词 chip（复用 `words` 键）

如果想让题干的每个生词变成可点的 chip，就把数据塞 `words`，并把 `dictUrl` 指回**你自己的路由**（skill 3 有完整路由示例）：

```python
data["words"] = [
    {
        "word": w,
        "audio": {"text": w, "lang": "en-US"},          # 点 chip 用浏览器 TTS 读
        "dictUrl": f"/api/v1/plugins/dictcard/lookup?word={w}",  # hover 时才请求
    }
    for w in words
]
```

路由只要返回 `{"word": ..., "phonetic": ..., "meanings": [...]}` 就行（`lib/englishDict.ts:66-80` 只读这三个字段）。
