# Skill 4：现在做不到的面，怎么绕

这份不是"最佳实践"，是**在现有能力边界内的逃生方案**。每条都标了代价和"什么时候该停手、等主程序改"。

> 能力缺口和改造点见 `docs/插件能力清单.md` 第 5 节。这里只给能跑的代码。

## 0. 缺口 → 绕法对照

| 你想做 | 现在缺什么 | 绕法 | 代价 | 该不该绕 |
|---|---|---|---|---|
| 判题后自动记错题本 | 没有 `answer.graded` 事件（`api/quiz.py:98-170` 三处判题都不 emit） | ① 插件路由 + 前端调；② Agent 工具；③ **实时查主库**（推荐） | ①要改前端；②只在聊天里；③每次查都要扫主库 | ③ 值得绕 |
| 上传资料后抽术语表 | 没有 `document.uploaded`（`api/kb.py:57-94` 无 emit） | 插件工具/路由接 `document_id`，读 `storage.read_parsed()` | 要人/Agent 触发一次 | 值得绕 |
| 每天定时干活 | 没有调度 API（`api.py:30-112`）；`reload()` 不停线程（`registry.py:507-537`） | 自己起 daemon 线程 | reload 泄漏、抢 SQLite | **尽量别绕** |
| 画函数图 / 挂视频外链 | 没有第 5 个 extensions 键（`EntityExtensions.tsx:555-559` 硬编码 4 键） | 塞进题干 markdown（题干支持 markdown + 图片 + 公式） | 污染题干、模型判题时会看到 | 临时可绕 |
| 独立页面 / 侧栏入口 | 前端静态打包，无动态加载（`data/nav.ts:22-48`、`routes/index.tsx:129-130`） | 插件路由直接返回 HTML，markdown 里给链接整页打开 | 出了 App 壳，无导航 | 只适合"工具页" |
| 改判题/出题策略 | provider 未实现（`hooks.py:5-10`） | 无 | — | **等主程序** |

---

## 1. 判题后自动记错题本（无事件，靠"实时查主库"）

**思路**：不监听、不轮询、不复制数据——**错题本不是一张表，而是一个查询**。用户或 Agent 要看错题时，插件实时查主库 `quiz_answers`。

**为什么可行**：插件是进程内 Python 代码，能 `import src.*`（`external.py:343-376`；`tests_plugins/hello/main.py:44-53` 就是这么 import 主程序的）。

```python
"""错题本：实时查主库 quiz_answers，不落自己的表。"""

from src.core.database import SessionLocal   # 外部插件写 src.xxx 绝对导入
from src.models import GlobalQuestion, QuizAnswer

PLUGIN = {"id": "wrongbook", "name": "错题本", "description": "按错误次数排的错题清单"}


def list_wrong_questions(limit: int = 10) -> str:
    """列出最近做错/不会的题，按时间倒序。

    Args:
        limit: 返回几条，默认 10，最多 50
    """
    n = max(1, min(int(limit or 10), 50))
    db = SessionLocal()
    try:
        rows = (
            db.query(QuizAnswer)
            .filter(QuizAnswer.status.in_(("wrong", "unknown")))
            .order_by(QuizAnswer.answered_at.desc())
            .limit(n)
            .all()
        )
        if not rows:
            return "还没有错题记录。"
        out = []
        for r in rows:
            q = db.get(GlobalQuestion, r.question_id)
            stem = (q.stem if q else "").replace("\n", " ")[:120]
            out.append(f"- [{r.status}] {stem}（{r.answered_at:%Y-%m-%d}）")
        return "最近的错题：\n" + "\n".join(out)
    finally:
        db.close()          # NullPool：不关会一直占连接（core/database.py:34-45）


def register(api) -> None:
    api.tool(list_wrong_questions)
    api.prompt_section("用户问「我最近错哪些题」时调 list_wrong_questions，不要凭空说。")
```

**红线**：**只读**。写主库会绕过主流程的事务、唯一索引（`quiz_answers` 上有 `uq_quiz_answers_session_question`，`models/quiz.py:60-62`）和统计逻辑，早晚出事。

**要"判题那一刻就记下来"怎么办**：现在只能等主程序加 `emit("answer.graded", ...)`（`api/quiz.py:98-104,126-148,151-170` + `services/quiz.py:956`）。改造量：小。见 `docs/插件能力清单.md` 5.4。

---

## 2. 上传资料后抽术语表（无事件，靠"显式触发"）

**思路**：插件提供一个"抽这份文档的术语表"的能力，由用户在聊天里说一句、或前端按钮触发（前端按钮要主程序改，聊天里说不用）。

```python
"""术语表抽取：读主程序已解析好的 markdown，不自己解析 PDF。"""

import re

from src.core.storage import storage        # storage.read_parsed(doc_id)（core/storage.py:90）

PLUGIN = {"id": "termextract", "name": "术语抽取", "description": "从已上传资料里抽术语"}

_TERM_RE = re.compile(r"\*\*(.{2,20}?)\*\*")   # 演示用：把加粗词当术语候选


def extract_terms(document_id: str) -> str:
    """从一份已上传的资料里抽术语候选。

    Args:
        document_id: 资料 id（知识库里的文档 id）
    """
    text = storage.read_parsed(document_id)
    if not text:
        return "这份资料还没解析出正文（等解析完成，或它本来就没有文本层）。"
    seen: list[str] = []
    for term in _TERM_RE.findall(text):
        term = term.strip()
        if term and term not in seen:
            seen.append(term)
        if len(seen) >= 30:
            break
    if not seen:
        return "没抽到明显的术语候选，可以换一份资料或改用模型总结。"
    return "术语候选：\n" + "\n".join(f"- {t}" for t in seen)


def register(api) -> None:
    api.tool(extract_terms)
    api.prompt_section(
        "用户说「帮我抽这份资料的术语表」时，先用 search_knowledge_base 找到 document_id，"
        "再调 extract_terms；抽完问用户要不要存进术语表。"
    )
```

**和 skill 3 组合**：抽完直接写进 `api.data_dir/glossary.json`，就是完整的"上传→术语表"链路（只是触发方式是"说一句"而不是"自动"）。

**注意**：`storage.read_parsed()` 只返回已解析完成的文本；PDF 是后台解析的（`api/kb.py:76-77`），刚上传时可能还没有。

---

## 3. 定时任务（能跑，但别在生产用）

**为什么危险**（三条都真实）：

1. `reload()` 只清钩子和模块，**不停线程**（`registry.py:507-537`）。每次安装/启停/升级都会 `reload()` → 线程数 +1，旧线程继续跑。
2. 主程序自己的周期循环是唯一的（180 秒任务轮询，`main.py:171-187`），它不知道你也在跑。
3. SQLite 是 `NullPool` + `WAL`（`core/database.py:34-45`），长事务会拖垮全站。

```python
"""定时任务（实验性）：每小时扫一次，做点自己的事。

风险已知：reload 不会停这个线程，装/卸/启停会叠加。
所以：① 只做幂等、可重入的事；② 别长事务；③ 出错自己吞。
"""

import logging
import threading
import time

logger = logging.getLogger(__name__)

PLUGIN = {"id": "ticker", "name": "定时示例", "description": "每小时做一件事（实验性）"}

_INTERVAL = 3600
_started = False


def _tick() -> None:
    while True:
        try:
            _do_one_round()
        except Exception:
            logger.warning("插件 ticker 本轮失败", exc_info=True)
        time.sleep(_INTERVAL)


def _do_one_round() -> None:
    # 这里放你要做的事；务必幂等（可能被多个线程同时跑到）
    logger.info("ticker 跑了一轮")


def register(api) -> None:
    global _started
    if _started:                 # 同一进程里 reload 时别再起一个（挡不住 reload 清模块的情况）
        return
    _started = True
    threading.Thread(target=_tick, name="ticker", daemon=True).start()
```

**更好的替代：把"定时"改成"顺带"**

| 想要 | 改成 | 为什么更好 |
|---|---|---|
| 每天生成复习任务 | 在 `question.presented` 钩子里检查"今天是否已生成"，没有就顺手生成 | 只在用户真的打开题目时才算，不空转 |
| 每小时刷新缓存 | 在工具/路由被调用时判断缓存过期 | 懒加载，没有无效计算 |
| 每天提醒用户 | 交给 Tina 的任务系统（`models/goal.py:58-80`） | 主程序已有 UI 和完成判定 |

**真要正式支持**：给 `PluginAPI` 加 `api.job(interval=..., fn=...)`，并让 `registry.reload()` 停掉旧任务。改造量：中（见 `docs/插件能力清单.md` 5.4）。

---

## 4. 函数图 / 视频外链（无第 5 个 extensions 键）

**思路**：题干是 markdown，**支持图片和公式**（`MarkdownWithMath.tsx:217-248`，`img` 的 `src` 以 `/` 开头时原样使用）。所以插件可以：

1. 自己产出一张图（SVG/PNG）放在自己的路由上；
2. 在 `question.presented` 钩子里往 `payload["stem"]` 追加一行 markdown 图片/链接。

### 4.1 插件产出 SVG（零依赖，不用 matplotlib）

```python
"""函数图像（演示）：插件算点 → 输出 SVG → 钩子把图塞进题干 markdown。"""

import math

from fastapi.responses import Response

PLUGIN = {"id": "mathplot", "name": "函数图", "description": "给二次函数题干配一张图"}

_W, _H, _PAD = 320, 200, 24


def chart_svg(a: float = 1.0, b: float = 0.0, c: float = 0.0,
              x_min: float = -5.0, x_max: float = 5.0) -> Response:
    """GET /api/v1/plugins/mathplot/chart.svg?a=1&b=0&c=-2

    只画 y = a·x² + b·x + c，参数全由调用方给，**不做表达式求值**（别 eval 用户输入）。
    """
    if x_max <= x_min:
        x_min, x_max = -5.0, 5.0
    xs = [x_min + (x_max - x_min) * i / 100 for i in range(101)]
    ys = [a * x * x + b * x + c for x in xs]
    y_min, y_max = min(ys), max(ys)
    if math.isclose(y_max, y_min):
        y_max = y_min + 1.0

    def px(x: float) -> float:
        return _PAD + (x - x_min) / (x_max - x_min) * (_W - 2 * _PAD)

    def py(y: float) -> float:
        return _H - _PAD - (y - y_min) / (y_max - y_min) * (_H - 2 * _PAD)

    points = " ".join(f"{px(x):.1f},{py(y):.1f}" for x, y in zip(xs, ys))
    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{_W}" height="{_H}" '
        f'viewBox="0 0 {_W} {_H}">'
        f'<rect width="{_W}" height="{_H}" fill="#fff"/>'
        f'<polyline fill="none" stroke="#0e7490" stroke-width="2" points="{points}"/>'
        f"</svg>"
    )
    return Response(
        content=svg,
        media_type="image/svg+xml",
        headers={"Cache-Control": "private, max-age=86400"},
    )


def attach_chart(payload: dict) -> dict:
    """钩子：题干里出现「x²/x^2」这种二次函数，就在题干后面追加一张图。"""
    if not isinstance(payload, dict):
        return payload
    stem = str(payload.get("stem") or "")
    if "x^2" not in stem and "x²" not in stem:
        return payload
    # 绝对路径以 / 开头，前端 <img src> 原样使用（MarkdownWithMath.tsx:238-248）
    img = "![函数图像](/api/v1/plugins/mathplot/chart.svg?a=1&b=0&c=-2)"
    payload["stem"] = f"{stem}\n\n{img}"
    return payload


def register(api) -> None:
    api.route("/chart.svg", chart_svg)
    api.on("question.presented", attach_chart)
```

**代价（务必知道）**

- 污染题干：模型判题/讲题时会看到这行 markdown，可能照着念。
- 图片走 `/api/v1`，**要登录**；同源 `<img>` 会带 cookie，所以能显示（`main.py:85-117`）。
- 每次钩子都拼字符串，图片本身有 `Cache-Control` 才不至于反复算。
- 前端在 dev 模式下若跨源，`/api/...` 可能 404，需要绝对地址（用 `getApiBase()` 的等价逻辑，但钩子在**后端**，拿不到前端的 base）——生产同源部署最省事。

### 4.2 视频/文档外链

同一个思路，把"图"换成"链接"：

```python
payload["stem"] = f"{stem}\n\n[▶ 知识点视频讲解](https://example.com/v/123)"
```

缺点一样：链接进了题干正文，样式不可控、不能做卡片。**想要正经的卡片按钮，等主程序加通用 `card`/`link` 键**（`docs/插件能力清单.md` 3.3，改造量：小）。

---

## 5. 独立页面（没有 UI 扩展点，但路由能返回 HTML）

**思路**：插件路由不一定要返回 JSON——可以返回 `HTMLResponse`，让用户从 markdown 链接**整页打开**。

```python
from fastapi.responses import HTMLResponse

PLUGIN = {"id": "termspage", "name": "术语页", "description": "插件自己的 HTML 页面"}

_PAGE = """<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>术语表</title>
<style>body{font:15px/1.7 system-ui;margin:24px;max-width:720px}li{margin:6px 0}</style>
<h1>术语表</h1>
<ul id="list"></ul>
<script>
fetch('/api/v1/plugins/termspage/data').then(r=>r.json()).then(d=>{
  document.getElementById('list').innerHTML =
    d.terms.map(t=>`<li><b>${t.term}</b>：${t.definition||''}</li>`).join('');
});
</script>
"""


def page() -> HTMLResponse:
    """GET /api/v1/plugins/termspage/page —— 浏览器整页打开"""
    return HTMLResponse(_PAGE)


def data() -> dict:
    return {"terms": [{"term": "光合作用", "definition": "植物用光能合成有机物"}]}


def register(api) -> None:
    api.route("/page", page)
    api.route("/data", data)
    api.prompt_section(
        "用户想看完整术语表时，把链接 /api/v1/plugins/termspage/page 发给他。"
    )
```

**代价**

- 出了 App 壳（侧栏/返回都没有），移动端 Capacitor 里可能跳外部浏览器。
- 页面里的 `fetch` 仍是同源，cookie 带得上，所以鉴权没问题。
- 这是"能用但不体面"的方案。想要真入口，需要主程序支持插件声明导航/页面（`docs/插件能力清单.md` 5.1，改造量：中-大）。

---

## 6. 什么时候该停手

| 情况 | 判断 |
|---|---|
| 你发现要"改前端才能让用户看见" | 停。列进 `docs/插件能力清单.md` 第 5 节，等主程序补通用键/页面宿主 |
| 你发现要"定时/后台常驻" | 停。先想能不能改成"用户操作时顺带做"（懒加载） |
| 你发现要"替换判题/出题逻辑" | 停。等 provider 机制（`hooks.py:5-10`） |
| 你发现要"往主库写" | 停。只读可以，写会绕过唯一索引和统计 |
| 你发现"塞了 extensions 但界面没反应" | 先查是不是用了第 5 个键（`EntityExtensions.tsx:555-559`），再查页面有没有挂渲染器（`docs/插件能力清单.md` 3.2） |
