"""试卷兜底解析：编号选择题 + 匹配/翻译/写作 section 不丢失。"""

from src.services.exam_paper_extractor import (
    attach_answers,
    normalize_question_types,
    outline_parts_from_text,
    parse_answer_key,
)


def test_outline_fallback_keeps_subjective_sections():
    text = """
## Section I Use of English
1. [A] denied [B] concluded [C] doubted [D] ensured
2. [A] protective [B] dangerous [C] sufficient [D] troublesome

## Section II Reading Comprehension
## Part A
21. [A] one [B] two [C] three [D] four
## Part B
Directions: Choose the most suitable heading for each numbered paragraph (41-45).

## Section III Translation
Translate the following text from English into Chinese.

## Section IV Writing
Write an essay based on the following chart.
"""
    parts = outline_parts_from_text(text)
    titles = [str(part.get("title") or "") for part in parts]
    assert "Section I Use of English" in titles
    assert "Part B" in titles
    assert "Section III Translation" in titles
    assert "Section IV Writing" in titles

    part_b = next(part for part in parts if part.get("title") == "Part B")
    assert part_b["questions"][0]["question_type"] == "single_choice"
    translation = next(part for part in parts if part.get("title") == "Section III Translation")
    assert translation["questions"][0]["question_type"] == "fill_blank"
    writing = next(part for part in parts if part.get("title") == "Section IV Writing")
    assert writing["questions"][0]["question_type"] == "fill_blank"


def test_answer_key_is_attached_to_questions():
    text = """
## Section I Use of English
1. [A] denied [B] concluded
2. [A] protective [B] dangerous

2014年全真试题答案
1. B  2. A
"""
    parts = outline_parts_from_text(text)
    answers = parse_answer_key(text)
    assert answers == {1: "B", 2: "A"}
    attach_answers(parts, answers)
    questions = parts[0]["questions"]
    assert questions[0]["answer"] == "B"
    assert questions[1]["answer"] == "A"


def test_normalize_section_types_to_builtin_question_types():
    parts = [
        {"title": "Section II Reading Comprehension", "questions": [{"question_type": "short_answer"}]},
        {"title": "Part A", "questions": [{"question_type": "short_answer"}]},
        {"title": "Part B", "questions": [{"question_type": "short_answer"}]},
        {"title": "Section III Translation", "questions": [{"question_type": "short_answer"}]},
        {"title": "Section IV Writing", "questions": []},
        {"title": "Part A", "questions": [{"question_type": "short_answer"}]},
    ]
    normalize_question_types(parts)
    assert parts[0]["questions"][0]["question_type"] == "single_choice"
    assert parts[1]["questions"][0]["question_type"] == "single_choice"
    assert parts[2]["questions"][0]["question_type"] == "single_choice"
    assert parts[3]["questions"][0]["question_type"] == "fill_blank"
    assert parts[5]["questions"][0]["question_type"] == "fill_blank"
