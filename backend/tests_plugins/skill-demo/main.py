"""P4 示例插件：提示词槽位（F9）+ 技能（F11）。

安装/拷到 ``storage/plugins/skill-demo/`` 并 reload 后：

- 设置页插件详情能看到 3 条提示词片段、2 个技能；
- Tina 输入框下方出现「技能」chips（词汇精讲 / 语法纠错），按会话单选；
- 选中后聊天请求带 ``skills: [{plugin_id: "skill-demo", name: "词汇精讲"}]``，
  后端把技能的 instruction 注入**本轮** system prompt（不写库、不伪造用户消息）；
- ``api.prompt`` 注册的 chat 片段每轮注入；question_gen 片段只登记（该 target
  本轮还没有 agent 接线，见 docs/plugins/plugin-prompt-skill-api.md「未实现项」）。

注意：

- 工具函数所在模块**不要写 ``from __future__ import annotations``**（Tina 用
  ``inspect.signature`` 读真实类型生成 JSON Schema）。
- 技能 ``tools`` 必须引用**本插件已注册**的工具（``@api.tool``）；可以写短名
  ``lookup_word``（解析成 ``skill-demo_lookup_word``）或全名。
"""

PLUGIN = {
    "id": "skill-demo",
    "name": "提示词与技能演示",
    "version": "0.1.0",
    "description": "P4 智能层示例：提示词槽位 + 技能",
}


def lookup_word(word: str) -> str:
    """查一个英文单词的简明释义（示例工具）。

    Args:
        word: 要查的英文单词。
    """
    # 示例插件不联网，演示「技能引用了本插件工具」这条约束即可
    return f"{word}：示例释义（来自插件工具 skill-demo_lookup_word）"


def register(api):
    # 工具要先注册：api.skill(tools=[...]) 在注册期会校验引用是否存在
    api.tool(lookup_word)

    # ---- F9 提示词槽位：chat 每轮注入；question_gen 只登记（该 target 未接线） ----
    api.prompt(
        "chat",
        "system",
        "append",
        "讲解英语单词时：先给音标，再给词性与中文释义，最后给两个例句。",
    )
    api.prompt(
        "chat",
        "context",
        "append",
        "本轮如果涉及词汇，优先参考 skill-demo 的词汇讲解风格（简洁、先结论后例句）。",
    )
    api.prompt(
        "question_gen",
        "rubric",
        "append",
        "出英语题时，选项必须有一个明确正确答案，干扰项不能出现同义重复。",
    )

    # ---- F11 技能：用户在 Tina 输入框下方单选，选中才注入 ----
    api.skill(
        "词汇精讲",
        "把生词拆成音标、词性、例句讲清楚",
        instruction=(
            "遇到生词时按这个顺序讲：\n"
            "1. 先给音标（英式/美式）；\n"
            "2. 再给词性与中文释义；\n"
            "3. 最后给两个例句，并翻译。\n"
            "必要时调用 skill-demo_lookup_word 工具确认释义。"
        ),
        tools=["lookup_word"],
        icon="book",
    )
    api.skill(
        "语法纠错",
        "检查用户句子的语法并给出修改版",
        instruction=(
            "检查用户提供的英文句子：\n"
            "1. 只指出真正的语法/搭配问题，不重写风格；\n"
            "2. 每条问题给出「原句 → 修改」；\n"
            "3. 最后给一版完整修改稿。"
        ),
        icon="check",
    )
