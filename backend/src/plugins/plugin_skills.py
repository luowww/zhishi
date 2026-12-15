"""插件声明的技能（F11 ``api.skill``）：校验、注册期序列化、按选择注入。

和 ``plugins/skills.py`` 的区别
--------------------------------
``plugins/skills.py`` 是更早的 **Agent Skill 机制**：一份 ``SKILL.md``（frontmatter +
正文）丢进目录就生效，模型用 ``use_skill`` 工具按需取正文——**用户/教研**维护的文本能力。

本模块是 P4 的另一条线：**插件作者在 ``register(api)`` 里声明**一组「技能」，
每个技能有 name/description/instruction 和可选工具引用；用户在 Tina 输入框下方
按会话选择一个，聊天请求带 ``skills: [{plugin_id, name}]``，后端把 instruction
注入**本轮** system prompt。它不需要写文件、不需要模型额外调工具，跟着插件启停。

两者都叫「skill」但来源、生命周期、注入路径不同，所以没有合并；插件作者看到的
入口是 ``api.skill(...)``，接口文档见 ``docs/plugins/plugin-prompt-skill-api.md``。

校验规则（注册期执行，失败即 ``AppError(PLUGIN_SKILL_INVALID, 400)``）
--------------------------------------------------------------------
- ``name`` 必填、≤32 字符、单行（拒绝换行/控制符/bidi/零宽/Tag 字符/孤立代理项，
  但允许 ``❤️`` 这类带变体选择符的 emoji），且必须至少有一个**可见字符**
  （全零宽/空白/纯变体选择符不算填了）；同插件内重名拒绝
- ``description`` 必填、≤80 字符、单行（同上）
- ``instruction`` 可选、≤4KB（UTF-8 字节），允许多行。**注册时存原样文本**（校验字符/长度，
  不做 Markdown/保留标记转义）；转义只在注入时做（``build_skill_block``），
  所以 chip / ``GET /plugins-ui/skills`` 展示的是作者原文。
- ``tools`` 可选，最多 10 个，必须引用**本插件已注册**的工具名
  （``api.tools.tools_names``，即 ``<plugin_id>_<func>``；也接受省略插件前缀的短名）。
  **仅声明/展示用，不收敛本轮可用工具集**（所有插件工具本来就一起挂给 Agent），
  见 ``docs/plugins/plugin-prompt-skill-api.md`` §3。
- ``icon`` 可选，复用页面的 ``[a-z0-9-]{1,40}`` 白名单
- 一轮选中的技能 instruction 合计 ≤10KB（P4-6 注入体量预算）

注入时所有文本都走 ``plugins/prompt_fragments.py``：
``build_injected_block(..., instruction=True)`` 产生「先声明、再单行 JSON」的块，
换行被转义，无法伪造 ``## SYSTEM`` 小节、也无法携带 ``<keyword_action>``。
**注入由 ``registry.compose_chat_system_prompt`` 一次组装**（P4-4），本模块只出块。
"""

from __future__ import annotations

import re
from typing import Any, Iterable, NoReturn, Sequence

from ..core.errors import AppError

#: 技能名 / 描述上限（需求：≤32 / ≤80 字符，单行）。
MAX_SKILL_NAME_CHARS = 32
MAX_SKILL_DESCRIPTION_CHARS = 80
#: 技能说明上限（需求：≤4KB，UTF-8 字节）。
MAX_SKILL_INSTRUCTION_BYTES = 4 * 1024
#: 一轮选中技能的 instruction 合计上限（P4-6；3 个技能 × 4KB 会超，按预算拒绝）。
MAX_SKILLS_INJECTION_BYTES = 10 * 1024
#: 单插件最多声明多少个技能。
MAX_SKILLS_PER_PLUGIN = 20
#: 单个技能最多引用多少个工具。
MAX_SKILL_TOOLS = 10
#: 工具名单项长度上限（工具名本身是 ``<plugin_id>_<func>``，给足余量）。
MAX_SKILL_TOOL_CHARS = 64
#: 一轮聊天最多选择几个技能（需求：≤3）。
MAX_SKILLS_PER_REQUEST = 3
#: 选择项里的插件 id（与 host_ui / external 的插件 id 规则一致）。
PLUGIN_ID_RE = re.compile(r"^[a-z0-9_-]{1,64}$")


def _fail(message: str, *, code: str = "PLUGIN_SKILL_INVALID", status_code: int = 400) -> NoReturn:
    raise AppError(message, status_code=status_code, code=code)


def _clean_single_line(value: Any, label: str, max_chars: int) -> str:
    """必填、单行、≤max_chars、至少一个可见字符（name / description / tool 名共用）。"""
    from . import prompt_fragments

    if value is None:
        _fail(f"技能 {label} 必填")
    try:
        return prompt_fragments.sanitize_single_line(
            value, max_chars=max_chars, path=f"技能 {label} ", escape_markers=False
        )
    except AppError as exc:
        # 统一成本模块的错误码；文案保留（含具体超限/字符原因）
        raise AppError(exc.message, status_code=400, code="PLUGIN_SKILL_INVALID") from exc


def _clean_instruction(value: Any) -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        _fail("技能 instruction 必须是字符串")
    text = value.strip()
    if not text:
        return ""
    from .prompt_fragments import sanitize_prompt_text

    try:
        # 存**原样文本**（只校验）：注入时由 build_skill_block 统一转义。
        # 这样 chip / 只读接口看到的是作者写的原文，不会出现 ``\#`` / ``&#91;``。
        return sanitize_prompt_text(
            text,
            max_bytes=MAX_SKILL_INSTRUCTION_BYTES,
            path="技能 instruction ",
            escape_markers=False,
        )
    except AppError as exc:
        # 统一成本模块的错误码；文案保留（含具体超限/字符原因）
        raise AppError(exc.message, status_code=400, code="PLUGIN_SKILL_INVALID") from exc


def resolve_tools(
    plugin_id: str,
    tools: Any,
    registered_tools: Iterable[str],
) -> list[str]:
    """校验 ``tools`` 引用本插件已注册工具，返回**逻辑全名**列表（保序去重）。

    注册时工具名是 ``<plugin_id>_<func>``（Tina ``Tools`` 的命名规则）；
    插件作者写短名（``lookup_word``）也可以，只要能唯一映射到本插件已注册的工具。
    引用不存在的工具 = 拼写错误，直接拒绝（不要静默失效）。
    """
    if tools is None:
        return []
    if not isinstance(tools, (list, tuple)):
        _fail("技能 tools 必须是字符串数组")
    if len(tools) > MAX_SKILL_TOOLS:
        _fail(f"技能 tools 最多 {MAX_SKILL_TOOLS} 个（当前 {len(tools)}）")
    known = {str(name) for name in registered_tools}
    resolved: list[str] = []
    for raw in tools:
        name = _clean_single_line(raw, "tools", MAX_SKILL_TOOL_CHARS)
        full = name if name in known else f"{plugin_id}_{name}"
        if full not in known:
            _fail(f"技能引用的工具 {name!r} 未在本插件注册（已注册：{sorted(known)}）")
        if full in resolved:
            _fail(f"技能 tools 重复引用 {full!r}")
        resolved.append(full)
    return resolved


def build_skill(
    plugin_id: str,
    name: Any,
    description: Any,
    *,
    instruction: Any = None,
    tools: Any = None,
    icon: Any = None,
    registered_tools: Iterable[str] = (),
) -> dict:
    """校验并序列化一个技能（注册阶段调用）。

    返回 ``{name, description, instruction, tools, icon}``（文本已消毒）；
    非法时抛 ``AppError(PLUGIN_SKILL_INVALID, 400)``，插件加载失败并写日志。
    """
    clean_name = _clean_single_line(name, "name", MAX_SKILL_NAME_CHARS)
    clean_description = _clean_single_line(
        description, "description", MAX_SKILL_DESCRIPTION_CHARS
    )
    clean_instruction = _clean_instruction(instruction)
    resolved_tools = resolve_tools(plugin_id, tools, registered_tools)
    clean_icon: str | None = None
    if icon is not None:
        if not isinstance(icon, str):
            _fail("技能 icon 必须是字符串")
        icon = icon.strip()
        if icon:
            from .pages import ICON_RE

            if not ICON_RE.match(icon):
                _fail("技能 icon 只允许小写字母/数字/连字符，最长 40")
            clean_icon = icon
    return {
        "name": clean_name,
        "description": clean_description,
        "instruction": clean_instruction,
        "tools": resolved_tools,
        "icon": clean_icon,
    }


def validate_selection_name(value: Any) -> str:
    """聊天请求里 ``skills[].name`` 的单行/长度校验（选中时再查是否真的存在）。"""
    return _clean_single_line(value, "name", MAX_SKILL_NAME_CHARS)


def build_skill_block(skill: dict) -> str:
    """一个技能 → 注入 system prompt 的块（先声明、再单行 JSON）。

    注册时**存原样文本**（chip / 只读接口要展示作者原文），转义只在这里做：
    name/description/instruction 的 Markdown 标题与宿主保留标记（``<keyword_action>``
    等）在注入前统一转义，避免 chip 上出现 ``\\#`` / ``&#91;``。
    """
    from .prompt_fragments import (
        build_injected_block,
        neutralize_reserved_markers,
        neutralize_section_markers,
    )

    def _escape(value: Any) -> str:
        return neutralize_section_markers(neutralize_reserved_markers(str(value or "")))

    safe_name = _escape(skill["name"])
    payload = {
        "kind": "skill",
        "plugin_id": skill.get("plugin_id") or "",
        "name": safe_name,
        "description": _escape(skill["description"]),
        "instruction": _escape(skill.get("instruction") or ""),
        "tools": list(skill.get("tools") or []),
    }
    return build_injected_block(f"技能 · {safe_name}", payload, instruction=True)


def compose_skill_blocks(skills: Sequence[dict]) -> list[str]:
    """把选中的技能渲染成注入块列表（顺序 = 请求里的选择顺序）。

    返回的块由 ``registry.compose_chat_system_prompt`` 一次性拼进 system prompt；
    本函数**不改任何 agent**（P4-4：不要在已含 ``<keyword_action>`` 的 prompt 上
    反复 get/set）。
    """
    blocks: list[str] = []
    for skill in skills:
        if not skill.get("name"):
            continue
        blocks.append(build_skill_block(skill))
    return blocks


def skill_injection_bytes(skills: Sequence[dict]) -> int:
    """选中技能 instruction 的合计字节数（注入体量预算用，P4-6）。"""
    total = 0
    for skill in skills:
        total += len(str(skill.get("instruction") or "").encode("utf-8", errors="replace"))
    return total
