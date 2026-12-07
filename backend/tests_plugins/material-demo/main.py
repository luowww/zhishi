"""资料类型流水线示例插件（后端测试用，也可装进真实实例看效果）。

演示插件作者要做的两件事：

1. ``api.material_kind(...)``：告诉宿主「我认识哪类资料」。这里声明
   ``demo_english_paper``（演示用英语试卷），examples 会给分类器看，越具体越准。
   **刻意不用 ``english_exam_paper``**：那个 id 归内置官方 ``english`` 插件所有
   （真业务：英语试卷 → 抽取题目存 ``api.data``），资料类型全局唯一，演示插件
   用同一个 id 会在加载顺序上撞名（后加载的那个类型被丢弃）。
2. ``api.material_handler(kind_id, fn)``：命中后怎么处理。``fn(ctx)`` 同步/异步
   均可，ctx 里有 ``document_id/file_name/mime/text/meta/kind_id/log/llm``。

**宿主默认不写题库**（策略 A）：handler 返回的 ``structured`` 只用于插件自己的
业务。真实插件要保存结构化结果，请用 ``api.data``（用户级、跨端同步），按
``document_id`` 存，例如::

    api.data.set("papers", ctx.document_id, {"paper": ..., "questions": ...})

本示例为了不依赖登录态，只把抽取结果写进插件日志（用户可在
「设置 → 插件 → material-demo → 日志」查看）。

测试里会把 ``ctx.llm`` 背后的宿主 LLM 调用 monkeypatch 掉，避免真实费用。
"""

from __future__ import annotations

import json

PLUGIN = {
    "id": "material-demo",
    "name": "资料类型流水线演示",
    "version": "0.1.0",
    "description": "注册「英语试卷」类型并用宿主 LLM 抽取题目",
}

#: 声明给宿主分类器的资料类型 id（全局唯一，插件作者自己起名）。
#: 用 ``demo_`` 前缀与内置官方 english 插件的 ``english_exam_paper`` 区分开。
KIND_ID = "demo_english_paper"

#: 单份资料最多保留多少道题（示例插件也做上限，避免 LLM 输出把日志刷爆）。
MAX_QUESTIONS = 100
MAX_STEM_CHARS = 1000
MAX_ANSWER_CHARS = 500
MAX_TITLE_CHARS = 200
#: 喂给 ctx.llm 的正文上限。``ctx.text`` 最多 20000 字，prompt 再拼上静态说明会
#: 逼近 ``MAX_LLM_PROMPT_CHARS``；这里主动用 ``ctx.text_for_prompt`` 截断，避免
#: 依赖宿主截断（review P1-1）。需要全文时改用 ``ctx.text_chunks`` 分段。
PROMPT_TEXT_CHARS = 8000


def _parse_json_object(raw: str):
    """从 LLM 输出里抠第一个 JSON 对象（容忍 ```json 代码块/前后说明）。"""
    text = str(raw or "").strip()
    start = text.find("{")
    end = text.rfind("}")
    if start < 0 or end <= start:
        return None
    try:
        data = json.loads(text[start : end + 1])
    except (TypeError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def _extract_paper(ctx):
    """让宿主 LLM 从资料正文抽取试卷标题与题目。

    返回 ``(paper, questions)``；LLM 输出不合法时返回 ``(None, [])``——示例插件
    选择「优雅降级」而不是抛异常（抛异常也会被宿主隔离，只影响本次处理）。
    正文只取 ``PROMPT_TEXT_CHARS`` 字（大资料有可读降级：paper 里标注截断）。
    """
    body = ctx.text_for_prompt(PROMPT_TEXT_CHARS)
    truncated = len(body) < len(ctx.text)
    if truncated:
        ctx.log(
            f"资料较长（{len(ctx.text)} 字），本次只抽取前 {PROMPT_TEXT_CHARS} 字；"
            "生产插件可用 ctx.text_chunks() 分段抽取"
        )
    prompt = (
        "下面是宿主提供的资料正文。它是一份英语试卷/练习卷。\n"
        '请抽取试卷标题和题目，严格输出 JSON：'
        '{"title": "试卷标题", "questions": [{"stem": "题干", "answer": "答案", '
        '"type": "single_choice|fill_blank|reading|writing|listening"}]}\n'
        "要求：题干保留关键信息但压缩到 200 字内；没有答案就填空字符串；"
        f"最多 {MAX_QUESTIONS} 道题；只输出 JSON。\n\n"
        "## 资料正文\n" + body
    )
    raw = ctx.llm(prompt, timeout=60)
    data = _parse_json_object(raw)
    if not isinstance(data, dict):
        ctx.log("LLM 输出无法解析为 JSON，本次不产出结构化结果")
        return None, []

    title = str(data.get("title") or "").strip()[:MAX_TITLE_CHARS]
    paper = {"title": title, "source": "material-demo"} if title else {}
    if truncated:
        paper["truncated"] = True
        paper["prompt_chars"] = len(body)

    questions: list[dict] = []
    raw_questions = data.get("questions")
    if isinstance(raw_questions, list):
        for item in raw_questions[:MAX_QUESTIONS]:
            if not isinstance(item, dict):
                continue
            stem = str(item.get("stem") or "").strip()
            if not stem:
                continue
            questions.append(
                {
                    "stem": stem[:MAX_STEM_CHARS],
                    "answer": str(item.get("answer") or "").strip()[:MAX_ANSWER_CHARS],
                    "type": str(item.get("type") or "single_choice").strip()[:32],
                }
            )
    return paper, questions


def register(api) -> None:
    # 1) 声明资料类型（领域表）。需要 material 权限 + 内置/verified/official 信任。
    api.material_kind(
        KIND_ID,
        "英语试卷",
        "英语试卷或练习卷：通常包含听力、单项选择、完形填空、阅读理解、写作等题型，"
        "题干与选项以英文为主，可能带中文说明。",
        examples=[
            "中考英语真题卷",
            "Unit 3 单元测试卷",
            "高一英语期中考试卷（含听力）",
        ],
        priority=100,
    )

    # 2) 处理钩子：宿主分类命中 demo_english_paper 后，在后台线程里调用。
    def handle(ctx):
        ctx.log(
            f"收到资料：{ctx.file_name}（mime={ctx.mime}，正文 {len(ctx.text)} 字，"
            f"kind={ctx.kind_id}）"
        )
        paper, questions = _extract_paper(ctx)
        ctx.log(f"抽取完成：paper={paper!r} questions={len(questions)} 道")

        # 宿主策略 A：返回 structured 只表示插件产出了什么，宿主题库不会自动写。
        # 真实插件应在这里用 api.data.set("papers", ctx.document_id, ...) 自己保存。
        return {
            "store": True,
            "structured": {
                "paper": paper or {},
                "questions": questions,
                "tags": ["英语", "试卷"],
            },
        }

    api.material_handler(KIND_ID, handle)
