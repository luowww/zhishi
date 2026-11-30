"""给 Agent 注入插件工具（对话 Agent 之外的 6 个位置）。

为什么不放在 ``services/chat.py``
--------------------------------
``_with_plugins`` 原来只服务对话 Agent，写在 chat 里没问题；现在出题 / 讲题 /
任务 / 目录编排 / 陪读 / 专项训练也要用，让它们 import ``services.chat``
会拖进一大堆无关依赖（chat 是最大的服务模块），也容易绕出循环 import。
所以抽到这里，chat 改成调用本模块，行为不变（它永远注入，不受开关影响）。

为什么默认关闭（``config.plugins_agent_tools``）
------------------------------------------------
出题 / 编排 Agent 对提示词极其敏感——「只翻题不提交」「悄悄降级成规则版」
这类问题刚花大力气修过。多塞几个工具就会改变它的决策倾向；而且这些 Agent 的
提示词里**没有** ``plugin_tools`` 段落，模型手上有工具却不知道该用，等于白塞。

所以：**开关为 False 时这些 Agent 的行为完全不变**（连 ``tools=`` 参数都不动，
``create_agent`` 收到的 kwargs 和改之前一模一样）。

怎么用
------
::

    from ..plugins.agent_tools import plugin_agent_kwargs

    agent = create_agent(system_prompt=prompt, **plugin_agent_kwargs(tools.tools))

- 开关关闭 / 没有插件工具 → 返回 ``{}``，调用点行为与原来完全一致；
- 开关打开 → 返回 ``{"tools": [...原工具, ...插件工具], "mcp_client": <client>}``。
  MCP 工具执行时必须用注册插件时那个 client 实例，所以一并带上。
"""

from __future__ import annotations

import logging
from typing import Any

from ..core.config import config

logger = logging.getLogger(__name__)


def plugin_tools() -> list[Any] | None:
    """插件工具包列表；加载失败或没有插件时返回 None（绝不抛）。"""
    try:
        from .registry import plugin_registry

        return plugin_registry.tools()
    except Exception:
        logger.warning("加载插件工具失败", exc_info=True)
        return None


def plugin_mcp_client() -> Any:
    """执行 MCP 工具要用注册插件时那个 client 实例；拿不到返回 None。"""
    try:
        from .registry import plugin_registry

        return plugin_registry.mcp_client()
    except Exception:
        logger.warning("获取 MCP client 失败", exc_info=True)
        return None


def with_plugin_tools(base, *, force: bool = False):
    """把插件工具拼在 ``base`` 后面。

    ``force=True`` 忽略开关（对话 Agent 用：它一直是注入的，保持现状）。
    未开启 / 没有插件工具时**原样返回 base**（连 list 都不重建）。
    """
    if not force and not config.plugins_agent_tools:
        return base
    extra = plugin_tools()
    if not extra:
        return base
    base_list = list(base) if isinstance(base, list) else ([base] if base is not None else [])
    return [*base_list, *extra]


def plugin_agent_kwargs(base_tools=None, *, force: bool = False) -> dict:
    """给 ``create_agent(...)`` 的关键字参数：``tools``（必要时再加 ``mcp_client``）。

    开关关闭时返回 ``{"tools": base_tools}``——和手写 ``tools=base_tools`` 完全等价，
    所以调用点可以统一写成::

        create_agent(system_prompt=prompt, **plugin_agent_kwargs(tools.tools))

    不用在调用点写 if，也不会出现「关掉开关反而把原有工具丢了」这种事。
    """
    merged = with_plugin_tools(base_tools, force=force)
    kwargs: dict = {"tools": merged}
    if merged is not base_tools:
        # 真加了插件工具才需要 MCP client（执行 MCP 工具要按名字反查 server）
        client = plugin_mcp_client()
        if client is not None:
            kwargs["mcp_client"] = client
    return kwargs
