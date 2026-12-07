"""工具名一致性：提示词里写的名字必须是模型真正看到的。

tina 的 ``Tools(name="learning_path")`` 会给工具名加前缀
（``logic_name = f"{instance_name}_{original_name}"``），模型看到的是
``learning_path_search_document_pages``。提示词如果写裸名
``search_document_pages``，模型只能去调一个不存在的工具，最后退回
``chroma_search_documents``（那个不带页码），于是目录里 0 章有页码。
"""

from __future__ import annotations

from src.agents import learning_path_agent as agent_module
from src.tools.learning_path_tools import (
    SEARCH_TOOL_NAME,
    SUBMIT_TOOL_NAME,
    TOOL_GROUP,
    build_learning_path_tools,
)

MD = b"""# t

## a

hello
"""


def test_prompt_uses_namespaced_tool_names():
    prompt = agent_module.PROMPT.format(
        search_tool=SEARCH_TOOL_NAME, submit_tool=SUBMIT_TOOL_NAME
    )
    assert SEARCH_TOOL_NAME in prompt
    assert SUBMIT_TOOL_NAME in prompt
    # 不能再出现裸名（否则模型会调不存在的工具）
    assert "`search_document_pages(" not in prompt
    assert "调用 submit_learning_path " not in prompt


def test_registered_tools_are_prefixed(db):
    """真正注册出来的工具名要带组名前缀，和常量一致。"""
    doc = None
    from src.services.kb import kb_service

    doc = kb_service.ingest_upload(db, filename="tools.md", content=MD, async_parse=False)
    tools = build_learning_path_tools(doc.id)
    names = {t.name for t in tools._direct_tools}
    assert SEARCH_TOOL_NAME in names
    assert SUBMIT_TOOL_NAME in names
    assert TOOL_GROUP == "learning_path"
