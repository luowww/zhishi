"""21 个 TCN 学科中文名权威表（对齐 zhishi-web）与枚举归一。"""

from __future__ import annotations

DOMAIN_LABELS: dict[str, str] = {
    "higher_math": "高等数学",
    "math": "数学基础",
    "linear_algebra": "线性代数",
    "probability": "概率统计",
    "discrete_math": "离散数学",
    "data_structure": "数据结构",
    "c_lang": "C 语言",
    "computer_org": "计算机组成原理",
    "os": "操作系统",
    "network": "计算机网络",
    "database": "数据库原理",
    "ml_intro": "机器学习导论",
    "software_eng": "软件工程",
    "physics": "物理学",
    "univ_physics": "大学物理",
    "circuit_analysis": "电路分析",
    "analog_elec": "模拟电子",
    "digital_elec": "数字电子",
    "politics": "政治理论",
    "accounting": "会计学",
    "cet_english": "大学英语",
}

ALL_DOMAINS: tuple[str, ...] = tuple(DOMAIN_LABELS)

_LVR_LEVEL_MAP = {
    "none": "none",
    "normal": "none",
    "ok": "none",
    "low": "low",
    "warning": "medium",
    "medium": "medium",
    "high": "high",
    "critical": "high",
    "danger": "high",
}


def domain_label(domain: str | None, fallback: str | None = None) -> str:
    """未知学科回退到上游给的 label 或去下划线原串，不抛异常。"""
    key = str(domain or "").strip()
    if key in DOMAIN_LABELS:
        return DOMAIN_LABELS[key]
    text = str(fallback or "").strip()
    if text:
        return text
    return key.replace("_", " ") or "未知学科"


def normalize_lvr_level(value: object) -> str:
    """统一为 none / low / medium / high。"""
    raw = str(value or "").strip().lower()
    return _LVR_LEVEL_MAP.get(raw, "none")
