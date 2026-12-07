"""英语插件：英文题挂发音和生词，外加「卷子」（卷面 + 听力 + 做题）。

几个面都用上了（见 ``plugins/api.py``）：

- ``api.route``：``/dict``（查词）、``/dict/batch``（批量查词）、``/papers``（卷子 CRUD、
  听力音频上传/播放，见 ``routes.py``）、``/papers/imported``（资料流水线抽取结果）
- ``api.tool``：``english_lookup_word`` / ``english_list_english_papers``（见 ``tools.py``）
- ``api.on``：``question.presented`` 挂发音按钮 + 生词 chip
- ``api.prompt_section``：告诉 Tina 英语题的讲法
- ``api.material_kind`` / ``api.material_handler``：声明「英语试卷」资料类型，宿主解析完成
  后用宿主 LLM 分类，命中后交给本插件用 LLM 抽取结构化卷子，结果存 ``api.data``
  （见 ``exam_paper.py`` 与 ``docs/plugin-material-pipeline.md``）

发音**不依赖任何外部服务**：交给浏览器 / 系统 TTS（Web Speech API），插件只给
``{text, lang}``；以后要接真人录音或云端 TTS，把 ``audio.src`` 填上，前端会自动优先用 src。

产出挂在实体的 ``extensions.english`` 上（``audio`` / ``words`` / ``paper``），
前端用内置渲染器画——插件不碰前端代码。资料流水线的结构化结果不挂实体扩展，
而是 ``api.data``（用户级、跨端同步），由 ``GET /papers/imported[...]`` 读取。

**与 material-demo 的命名约定**：资料类型 ``english_exam_paper`` 归本插件（内置官方）；
演示插件 ``backend/tests_plugins/material-demo`` 使用 ``demo_english_paper``，两者
**不共用 kind_id**——流水线按全局唯一 id 排重，后加载插件撞名会丢弃该类型。
"""

from __future__ import annotations

import builtins
import re

from ...hooks import add_extension
from . import exam_paper, routes, tools

PLUGIN = {
    "id": "english",
    "name": "英语",
    "description": (
        "英文题的发音与生词、卷子（卷面 + 听力 + 做题）、查词（浏览器 TTS，无需联网）；"
        "内置「英语试卷」资料类型，解析完成后自动抽取题目结构化结果"
    ),
    "default_enabled": True,
}

# 英文题判定：ASCII 字母占「字母 + 汉字」的比例
_EN_RATIO_THRESHOLD = 0.45
# 抽生词：4 个字母以上，允许连字符和撇号（well-known / don't）
_WORD_RE = re.compile(r"[A-Za-z][A-Za-z'\-]{3,}")
_CJK_RE = re.compile(r"[\u4e00-\u9fff]")

# 高频词不当作生词
_STOPWORDS = frozenset(
    """
    that this these those with without from into onto about above after again
    against because before being below between both each every other some such
    than then them they their theirs there here when where which while whose
    what will would should could shall must have has had having does done doing
    been were was are is are not neither either very much many more most less
    least also just only even still yet ever never always often sometimes
    """.split()
)

_MAX_WORDS = 4


def _no_latex(text: str) -> str:
    """去掉 LaTeX 公式与命令，只留自然语言。

    `\\boldsymbol`、`\\begin{vmatrix}`、`a_{11}` 这些在 ASCII 统计里全是字母：
    不剥掉的话，一道中文数学题会被判成「英文题」（挂上发音按钮），
    `boldsymbol` 还会被当成生词抽出来挂 chip。
    """
    text = text or ""
    text = re.sub(r"\$\$[\s\S]*?\$\$", " ", text)
    text = re.sub(r"\$[^$\n]*\$", " ", text)
    text = re.sub(r"\\\([\s\S]*?\\\)", " ", text)
    text = re.sub(r"\\\[[\s\S]*?\\\]", " ", text)
    # 没被 $ 包住的残留命令（题干预览里常见）
    text = re.sub(r"\\[a-zA-Z]+", " ", text)
    return text


def _english_ratio(text: str) -> float:
    text = _no_latex(text)
    letters = sum(1 for ch in text if ch.isascii() and ch.isalpha())
    cjk = len(_CJK_RE.findall(text))
    total = letters + cjk
    return (letters / total) if total else 0.0


def _plain_text(text: str) -> str:
    """朗读用的纯文本：去掉公式、markdown 标记、连续空白。"""
    text = _no_latex(text)
    text = re.sub(r"[`*_>#\[\]()|]", " ", text)
    text = re.sub(r"\s+", " ", text)
    return text.strip()


def _keywords(text: str, limit: int = _MAX_WORDS) -> list[str]:
    seen: list[str] = []
    for raw in _WORD_RE.findall(_no_latex(text)):
        word = raw.strip("'-").lower()
        if len(word) < 4 or word in _STOPWORDS or word in seen:
            continue
        seen.append(word)
        if len(seen) >= limit:
            break
    return seen


def attach_english_extras(payload: dict) -> dict:
    """钩子：题目要发给前端前，英文题挂上发音按钮和生词。

    **不在这里查词典**——题目列表一次 20 题、每题好几个生词，同步查会拖慢首屏。
    只给每个词一个 ``dictUrl``，用户 hover / 点开时才查（见 ``dict.py``）。

    注意：本包里有个 ``dict.py``（词典模块），``from . import routes`` 之后包属性
    ``dict`` 就指向那个模块了，所以这里判类型用 ``builtins.dict``，不能写裸 ``dict``。
    """
    if not isinstance(payload, builtins.dict):
        return payload

    stem = str(payload.get("stem") or "")
    option_text = " ".join(
        str(opt.get("text") or "")
        for opt in (payload.get("options") or [])
        if isinstance(opt, builtins.dict)
    )
    sample = f"{stem} {option_text}".strip()
    if not sample or _english_ratio(sample) < _EN_RATIO_THRESHOLD:
        return payload

    spoken = _plain_text(stem)
    data: dict = {}
    if spoken:
        data["audio"] = [{"label": "朗读题干", "text": spoken, "lang": "en-US"}]

    words = _keywords(sample)
    if words:
        data["words"] = [
            {
                "word": word,
                "audio": {"text": word, "lang": "en-US"},
                # 前端 hover / 点开时才请求，避免首屏一次查几十个词
                "dictUrl": f"/api/v1/plugins/{PLUGIN['id']}/dict?word={word}",
            }
            for word in words
        ]

    if not data:
        return payload
    return add_extension(payload, PLUGIN["id"], data)


def register(api) -> None:
    # ---- 接口 ----
    api.route("/dict", routes.dict_lookup)
    api.route("/dict/batch", routes.dict_batch, methods=("POST",))
    api.route("/papers", routes.list_papers_route)
    api.route("/papers", routes.create_paper_route, methods=("POST",))
    # 注意顺序：/papers/imported 必须早于 /papers/{paper_id} 注册，否则会被
    # paper_id 路径参数吃掉（FastAPI 按注册顺序匹配，先到先得）。
    for path, handler, methods in routes.build_imported_routes(api):
        api.route(path, handler, methods=methods)
    api.route("/papers/{paper_id}", routes.get_paper_route)
    api.route("/papers/{paper_id}", routes.delete_paper_route, methods=("DELETE",))
    api.route("/papers/{paper_id}/audio", routes.upload_audio_route, methods=("POST",))
    api.route("/papers/{paper_id}/audio/{audio_id}", routes.get_audio_route)

    # ---- 资料类型流水线（官方插件 demo → 真业务）----
    # 声明 english_exam_paper + 处理钩子：宿主分类命中后调本插件用 ctx.llm 抽取
    # 结构化卷子，结果存 api.data("papers", document_id)；宿主题库默认不写。
    exam_paper.register_material(api)

    # ---- 工具 ----
    api.tool(tools.lookup_word)
    api.tool(tools.list_english_papers)

    # ---- 钩子 ----
    api.on("question.presented", attach_english_extras)

    # ---- 提示词 ----
    api.prompt_section(
        "用户问到英语题时：先说明题干在问什么，讲生词给中文释义，"
        "需要发音时提醒用户点题干旁的发音按钮（不要用音标符号硬凑）。\n"
        "学生要查单词可以直接调 english_lookup_word（只查单个词，别整句）。"
        "学生问「卷子/听力」时用 english_list_english_papers 看看上传过哪些卷子。"
        "上传英语试卷后系统会自动识别并抽取题目（卷子页可查看已导入的试卷），"
        "不用手工逐题录入。"
    )
