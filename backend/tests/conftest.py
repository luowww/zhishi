"""关卡学习的回归测试夹具：临时 SQLite + 最小数据（绝不碰 data/zhishi.db）。

`src.core.database` 在 import 时就按 config 建好 engine，所以必须在 import src 之前
把 ZHISHI_CONFIG 指向一份临时配置（数据库落在 pytest 的临时目录里）。
"""

from __future__ import annotations

import os
import shutil
import sys
import tempfile
from pathlib import Path

import pytest

BACKEND_DIR = Path(__file__).resolve().parent.parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

# ---- 临时配置：数据库 / 存储都放临时目录，跑完删掉 ----
_TMP_DIR = Path(tempfile.mkdtemp(prefix="zhishi-study-plan-test-"))
_CONFIG_PATH = _TMP_DIR / "config.yml"
_CONFIG_PATH.write_text(
    "\n".join(
        [
            "database_url: sqlite:///" + (_TMP_DIR / "test.db").as_posix(),
            "storage_dir: " + (_TMP_DIR / "storage").as_posix(),
            "image_base_dir: " + (_TMP_DIR / "images").as_posix(),
            "max_concurrency: 1",
            "",
        ]
    ),
    encoding="utf-8",
)
os.environ["ZHISHI_CONFIG"] = str(_CONFIG_PATH)


def pytest_sessionfinish(session, exitstatus):  # noqa: ARG001
    """整个测试会话结束后清掉临时目录。"""
    shutil.rmtree(_TMP_DIR, ignore_errors=True)


@pytest.fixture(autouse=True)
def _reset_current_user():
    """每个用例结束后切回匿名库。

    多用户隔离（B 方案）里 `switch_user()` 是**进程级**状态：用例里登录了 zhixu
    账号就会切到账号库，不切回来的话后面的用例会用错库。这里统一兜底。
    """
    yield
    from src.core.database import current_user_key, switch_user

    if current_user_key() is not None:
        switch_user(None, persist=False)


@pytest.fixture()
def isolate_login_background(monkeypatch):
    """登录接口测试只跑请求内的逻辑，避免后台同步跨用例访问重建中的库。"""
    from src.api import auth
    from src.services import gateway_key_refresher

    monkeypatch.setattr(auth, "_post_login_sync_background", lambda: None)
    monkeypatch.setattr(gateway_key_refresher, "start_refresher", lambda *args, **kwargs: None)


@pytest.fixture(scope="session")
def engine():
    """测试用的 SQLite 引擎（每个用例前重建表）。"""
    from src.core.database import engine as db_engine
    from src.core.database import init_db

    init_db()
    return db_engine


@pytest.fixture()
def db(engine):
    """每个用例一份干净的库 + 最小数据：1 份文档、1 道题。"""
    from src.core.database import Base, SessionLocal
    from src.models import Document, GlobalQuestion

    Base.metadata.drop_all(bind=engine)
    Base.metadata.create_all(bind=engine)

    session = SessionLocal()
    session.add(
        Document(
            id="doc_test",
            display_name="测试讲义",
            zone="study",
            content_hash="hash-test-doc",
            file_type="pdf",
        )
    )
    session.add(
        GlobalQuestion(
            id="q_test_1",
            content_hash="hash-q-test-1",
            stem="1+1=?",
            question_type="fill_blank",
            answer="2",
            explanation="基础题",
        )
    )
    session.commit()
    try:
        yield session
    finally:
        session.close()


@pytest.fixture()
def service():
    """规则版编排（关掉 LLM），测试不依赖外部模型。"""
    from src.services.study_plan import study_plan_service

    old_llm = study_plan_service.enable_llm
    old_agent = study_plan_service.enable_agent_selection
    study_plan_service.enable_llm = False
    study_plan_service.enable_agent_selection = False
    try:
        yield study_plan_service
    finally:
        study_plan_service.enable_llm = old_llm
        study_plan_service.enable_agent_selection = old_agent
