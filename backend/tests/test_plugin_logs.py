"""插件日志环形缓冲：按插件隔离、limit/since、环形覆盖、清空。"""

from __future__ import annotations

from src.plugins import log_buffer


def setup_function() -> None:
    log_buffer.clear()


def test_append_and_get():
    log_buffer.append("demo", "info", "hello")
    rows = log_buffer.get("demo")
    assert len(rows) == 1
    assert rows[0]["message"] == "hello"
    assert rows[0]["level"] == "info"


def test_isolated_by_plugin():
    log_buffer.append("a", "info", "from a")
    log_buffer.append("b", "info", "from b")
    assert [r["message"] for r in log_buffer.get("a")] == ["from a"]
    assert [r["message"] for r in log_buffer.get("b")] == ["from b"]


def test_since_filters_old_lines():
    for i in range(3):
        log_buffer.append("demo", "info", f"line {i}")
    rows = log_buffer.get("demo")
    last_seq = rows[-1]["seq"]
    assert log_buffer.get("demo", since=last_seq) == []


def test_limit_returns_tail():
    for i in range(10):
        log_buffer.append("demo", "info", f"line {i}")
    rows = log_buffer.get("demo", limit=3)
    assert [r["message"] for r in rows] == ["line 7", "line 8", "line 9"]


def test_ring_buffer_caps_at_max_lines():
    for i in range(log_buffer.MAX_LINES + 20):
        log_buffer.append("demo", "info", f"line {i}")
    rows = log_buffer.get("demo", limit=log_buffer.MAX_LINES)
    assert len(rows) == log_buffer.MAX_LINES
    assert rows[-1]["message"].endswith(str(log_buffer.MAX_LINES + 19))


def test_plugin_logger_writes_buffer():
    logger = log_buffer.plugin_logger("demo")
    logger.info("处理了 %d 条", 3)
    logger.error("失败了：%s", "boom")
    rows = log_buffer.get("demo")
    assert rows[0]["message"] == "处理了 3 条"
    assert rows[1]["level"] == "error"


def test_clear_one_and_all():
    log_buffer.append("a", "info", "x")
    log_buffer.append("b", "info", "y")
    log_buffer.clear("a")
    assert log_buffer.get("a") == []
    assert len(log_buffer.get("b")) == 1
    log_buffer.clear()
    assert log_buffer.get("b") == []
