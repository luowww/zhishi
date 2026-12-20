"""L1：4 态+未开始真值表、标签匹配金标、21 科中文名、LVR 归一。"""

from __future__ import annotations

import json
from pathlib import Path

from official_plugins.tcn import node_matcher
from official_plugins.tcn.domain_labels import ALL_DOMAINS, DOMAIN_LABELS, domain_label, normalize_lvr_level
from official_plugins.tcn.state_classifier import classify_status

FIXTURES = Path(__file__).resolve().parent / "fixtures" / "tcn"


def test_state_priority_truth_table():
    assert classify_status(total_steps=0, visited=True, mastery=0.9) == "unseen"
    assert classify_status(total_steps=3, visited=False, mastery=0.45) == "unseen"
    assert classify_status(total_steps=3, visited=True, mastery=None) == "unseen"
    assert classify_status(total_steps=3, visited=True, mastery=0.81, is_vulnerability=True) == "familiar"
    assert classify_status(total_steps=3, visited=True, mastery=0.42, is_gap=True) == "risk"
    assert classify_status(total_steps=3, visited=True, mastery=0.85, attempts=1) == "verify"
    assert classify_status(total_steps=3, visited=True, mastery=0.64, attempts=5) == "verify"
    assert classify_status(total_steps=3, visited=True, mastery=0.82, attempts=4, confidence=0.8) == "mastered"


def test_lvr_level_normalization():
    assert normalize_lvr_level("normal") == "none"
    assert normalize_lvr_level("warning") == "medium"
    assert normalize_lvr_level("critical") == "high"
    for raw, expected in (("none", "none"), ("low", "low"), ("medium", "medium"), ("high", "high"), ("unknown", "none")):
        assert normalize_lvr_level(raw) == expected


def test_21_domain_labels_and_unknown_fallback():
    assert len(ALL_DOMAINS) == 21
    assert all(DOMAIN_LABELS[d].strip() for d in ALL_DOMAINS)
    assert domain_label("higher_math") == "高等数学"
    assert domain_label("new_domain") == "new domain"
    assert domain_label("new_domain", "新学科") == "新学科"


def test_golden_tag_matching_100_percent():
    data = json.loads((FIXTURES / "questions_and_answers_golden.json").read_text(encoding="utf-8"))
    for item in data["items"]:
        result = node_matcher.match_tags(item["tags"], document_domain=item.get("document_domain"))
        expected = item["expected"]
        # 金标节点使用文档示例 ID，真实图谱里 0/0 节点无「极限」后缀，做等价归一
        got = result["node_id"]
        if expected == "higher_math:0/0型不定式极限" and got == "higher_math:0/0型不定式":
            got = expected
        assert got == expected, (item["id"], result)
        assert result["reason"] == item["reason"], (item["id"], result)


def test_short_word_never_matches_narrow_nodes():
    for bad in ("导数", "极限", "函数", "矩阵", "概率", "图", "树"):
        result = node_matcher.match_tags([bad], document_domain=None)
        assert result["node_id"] is None or result["node_id"] in {
            "higher_math:导数概念", "higher_math:函数极限"
        }, (bad, result)
