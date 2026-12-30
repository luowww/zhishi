"""竹渐云端网关内可选模型目录。

设计原则（Issue #24）：
- 客户端沿用现有网关地址、短效 API Key 与自动续期机制，不直连模型供应商；
- 用户选择模型只切换请求体里的 ``model`` 字段（网关注册表 ``model_id``）；
- 供应商路由、凭据管理与竹渐积分计费全部由云端网关统一处理，客户端不保存
  任何第三方 API Key / Base URL。

网关注册表（zhixu-backend ``LLM_MODEL_REGISTRY``）只接受 ``model_id``，且须匹配
``^[a-z0-9][a-z0-9._-]{0,63}$``（全小写）。未选择模型时沿用现有默认
``deepseek-flash``。

当前名单按推荐顺序：**DeepSeek-Flash 为首要/默认**，其次智谱 GLM-5.3-Flash、
阿里云百炼 Qwen3.8-Flash、MiniMax-M3.1-Flash。新增模型需要云端在
``LLM_MODEL_REGISTRY`` 中登记同名的 ``model_id`` 并配置凭据与单价（见 PR 说明）。
"""

from __future__ import annotations

from typing import Any, Optional

#: 网关注册表里的默认模型（未选择时沿用）。
DEFAULT_MODEL_ID = "deepseek-flash"

#: 网关内可选模型目录（顺序即推荐顺序：DeepSeek 为首要/默认）。
_GATEWAY_CATALOG: tuple[dict[str, Any], ...] = (
    {
        "model_id": "deepseek-flash",
        "display_name": "DeepSeek-Flash",
        "provider_id": "deepseek",
        "provider_name": "DeepSeek",
        "tags": ["首要", "默认"],
        "recommended": True,
        "default": True,
    },
    {
        "model_id": "glm-5.3-flash",
        "display_name": "GLM-5.3-Flash",
        "provider_id": "zhipu",
        "provider_name": "智谱 BigModel",
        "tags": ["多模态", "上下文 1M"],
        "recommended": False,
        "default": False,
    },
    {
        "model_id": "qwen3.8-flash",
        "display_name": "Qwen3.8-Flash",
        "provider_id": "qwen",
        "provider_name": "阿里云百炼",
        "tags": ["企业稳定", "多模态"],
        "recommended": False,
        "default": False,
    },
    {
        "model_id": "minimax-m3.1-flash",
        "display_name": "MiniMax-M3.1-Flash",
        "provider_id": "minimax",
        "provider_name": "MiniMax 开放平台",
        "tags": ["超长输出", "Agent"],
        "recommended": False,
        "default": False,
    },
)


def model_catalog() -> list[dict[str, Any]]:
    """返回网关内可选模型目录副本（避免调用方修改模块常量）。"""
    return [dict(item) for item in _GATEWAY_CATALOG]


def default_model_id() -> str:
    """未选择模型时沿用的默认模型。"""
    return DEFAULT_MODEL_ID


def selectable_model_ids() -> list[str]:
    """可按顺序展示/保存的 ``model_id`` 列表。"""
    return [str(item["model_id"]) for item in _GATEWAY_CATALOG]


def find_model(model_id: Optional[str]) -> Optional[dict[str, Any]]:
    """按网关 ``model_id`` 精确查找目录项（只认网关实际接受的 model 值）。"""
    wanted = str(model_id or "").strip()
    if not wanted:
        return None
    for item in _GATEWAY_CATALOG:
        if item["model_id"] == wanted:
            return dict(item)
    return None


def is_supported_model(model_id: Optional[str]) -> bool:
    return find_model(model_id) is not None
