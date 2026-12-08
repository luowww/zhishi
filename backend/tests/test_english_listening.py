"""英语插件：听力绑定/听力页（试卷归主程序，插件只存绑定）。"""

from __future__ import annotations

from src.models import ExamPaper
from src.plugins.builtin.english import listening


class _FakeData:
    def __init__(self):
        self.rows: dict[str, dict] = {}

    def get(self, namespace: str, record_id: str):
        return self.rows.get(record_id)

    def set(self, namespace: str, record_id: str, payload):
        self.rows[record_id] = payload

    def list(self, namespace: str, limit: int = 100, cursor=None):
        return list(self.rows.values())[:limit]


def test_listening_bind_and_list(db):
    paper = ExamPaper(id="doc_test", document_id="doc_test", title="英语真题", subject="english")
    db.add(paper)
    db.commit()
    data = _FakeData()
    api = type("FakeApi", (), {"data": data})()
    routes = {path: handler for path, handler, _ in listening.build_routes(api)}

    result = routes["/listening/bind"](
        listening.ListeningBindIn(
            paper_id="doc_test",
            section_id="0",
            media_url="/api/v1/media/audio/a.mp3",
            title="Listening A",
        ),
        db=db,
    )
    assert result["ok"] is True
    listed = routes["/listening"]()
    assert listed["total"] == 1
    assert listed["units"][0]["section_id"] == "0"

    # 同一 section 重绑是替换，不重复追加
    routes["/listening/bind"](
        listening.ListeningBindIn(
            paper_id="doc_test",
            section_id="0",
            media_url="/api/v1/media/audio/b.mp3",
        ),
        db=db,
    )
    assert len(routes["/listening"]()["units"]) == 1


def test_listening_page_has_dynamic_list():
    layout = listening.page_layout()
    children = layout["children"]
    dynamic = [c for c in children if c.get("type") == "list"]
    assert dynamic
    assert dynamic[0]["source"]["route"] == "/listening"
