"""回归：短效网关 Key 续期时，长任务/长对话不能继续使用已吊销的旧 Key。"""

from __future__ import annotations

import pytest

from src.core.errors import AppError


def test_llm_request_uses_latest_gateway_key(monkeypatch):
    from src.core import llm
    from src.services import gateway

    monkeypatch.setattr(
        gateway,
        "gateway_credentials",
        lambda db=None: ("fresh-key", "http://gateway.test/v1"),
    )
    api = llm._GatewayBaseAPI(
        model="deepseek-flash",
        api_key="stale-key",
        base_url="http://gateway.test/v1",
    )
    headers = api._prepare_headers()
    assert headers["Authorization"] == "Bearer fresh-key"
    assert headers["X-Device-Id"]


def test_ocr_401_retries_with_fresh_gateway_key(monkeypatch):
    from src.services import gateway
    from src.services.mineru import MineruService

    creds = iter(
        [
            ("stale-key", "http://gateway.test/v1"),  # 入口检查
            ("stale-key", "http://gateway.test/v1"),  # 第一次请求
            ("fresh-key", "http://gateway.test/v1"),  # 401 后重取
        ]
    )
    seen: list[str] = []

    monkeypatch.setattr(gateway, "gateway_credentials", lambda db=None: next(creds))

    svc = MineruService()

    def fake_ocr(api_key, base_url, data, filename):
        seen.append(api_key)
        if api_key == "stale-key":
            raise AppError("无效的 API Key", status_code=401)
        return {"page_mds": [{"page": 1, "markdown": "ok"}], "images": {}}

    monkeypatch.setattr(svc, "_gateway_ocr_call", fake_ocr)
    result = svc._parse_pdf_via_gateway(b"not-a-real-pdf", filename="scan.pdf")

    assert seen == ["stale-key", "fresh-key"]
    assert result["page_mds"][0]["markdown"] == "ok"
