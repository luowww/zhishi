"""市场客户端 official 验签（P1-1）：只有签名、https、sha256 三者都成立才给 official。

用假的 ``httpx.Client`` 模拟市场响应，不连真实网络；覆盖：

- 正确签名 → official=True；
- 篡改包 / 篡改 sha / 用别的 id·版本签名 / 无公钥 / 公钥错误 → official=False（不阻断下载）；
- 明文远程市场 → 不授予 official；http loopback 允许；
- download_url 跨源 → 直接拒绝（Bearer token 不外带）；
- 版本级：旧版本不因 latest 是 official 而继承。
"""

from __future__ import annotations

import base64
import hashlib
import io
import json
import zipfile

import httpx
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from src.plugins import market_client

PLUGIN_ID = "demo"
VERSION = "1.0.0"
MARKET_URL = "https://market.example"


def _make_zip(plugin_id: str = PLUGIN_ID, version: str = VERSION) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(
            "plugin.json",
            json.dumps(
                {"id": plugin_id, "name": "演示", "version": version, "api_version": "1", "entry": "main.py"}
            ),
        )
        zf.writestr("main.py", 'PLUGIN = {"id": "%s"}\n\ndef register(api):\n    pass\n' % plugin_id)
    return buf.getvalue()


def _keypair() -> tuple[Ed25519PrivateKey, str]:
    key = Ed25519PrivateKey.generate()
    public_raw = key.public_key().public_bytes(
        encoding=serialization.Encoding.Raw,
        format=serialization.PublicFormat.Raw,
    )
    return key, base64.b64encode(public_raw).decode()


def _sign(key: Ed25519PrivateKey, plugin_id: str, version: str, sha256: str) -> str:
    payload = f"{plugin_id}|{version}|{sha256}".encode()
    return base64.b64encode(key.sign(payload)).decode()


class _Response:
    def __init__(self, *, json_data=None, content: bytes = b"", status: int = 200) -> None:
        self._json = json_data
        self.content = content
        self.status_code = status

    def raise_for_status(self) -> None:
        if self.status_code >= 400:
            raise httpx.HTTPStatusError("error", request=None, response=None)  # type: ignore[arg-type]

    def json(self):
        return self._json


class _FakeClient:
    """按 path 返回预置响应；记录调用链。"""

    routes: dict[str, _Response] = {}
    calls: list[str] = []

    def __init__(self, *args, **kwargs) -> None:
        pass

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def get(self, path: str, params=None):
        _FakeClient.calls.append(path)
        if path not in _FakeClient.routes:
            raise AssertionError(f"未预期的市场请求：{path}")
        return _FakeClient.routes[path]


@pytest.fixture()
def market(monkeypatch):
    """默认：https 市场 + 已配置公钥；返回配置入口（每个用例可覆盖 routes）。"""
    key, public_b64 = _keypair()
    package = _make_zip()
    sha = hashlib.sha256(package).hexdigest()
    monkeypatch.setattr(market_client.httpx, "Client", _FakeClient)
    monkeypatch.setattr(market_client, "market_url", lambda: MARKET_URL)
    monkeypatch.setattr(market_client, "market_token", lambda: "test-token")
    monkeypatch.setattr(market_client, "market_public_key", lambda: public_b64)
    _FakeClient.calls = []

    class Ctx:
        private_key = key
        package_bytes = package
        digest = sha
        public_key = public_b64

        @staticmethod
        def set_routes(
            *,
            signature: str | None = None,
            official: bool = True,
            detail_sha: str | None = None,
            detail_plugin_id: str = PLUGIN_ID,
            version: str = VERSION,
            url: str | None = None,
            content: bytes | None = None,
            link_sha: str | None = None,
            versions_extra: list[dict] | None = None,
        ) -> None:
            digest = detail_sha if detail_sha is not None else sha
            sig = signature if signature is not None else _sign(key, PLUGIN_ID, version, sha)
            version_row = {
                "version": version,
                "sha256": digest,
                "official": official,
                "official_signature": sig if official else None,
            }
            versions = [version_row, *(versions_extra or [])]
            _FakeClient.routes = {
                f"/api/v1/plugins/{PLUGIN_ID}": _Response(
                    json_data={
                        "plugin_id": detail_plugin_id,
                        "status": "active",
                        "official": official,
                        "latest": version_row,
                        "versions": versions,
                    }
                ),
                f"/api/v1/plugins/{PLUGIN_ID}/versions/{version}/download-url": _Response(
                    json_data={
                        "url": url or f"{MARKET_URL}/api/v1/download/{PLUGIN_ID}/{version}?exp=1&sig=x",
                        "sha256": link_sha if link_sha is not None else digest,
                        "official": official,
                        "official_signature": sig if official else None,
                    }
                ),
                f"/api/v1/download/{PLUGIN_ID}/{version}?exp=1&sig=x": _Response(
                    content=content if content is not None else package
                ),
            }

    yield Ctx


def test_valid_signature_grants_official(market):
    market.set_routes()
    result = market_client.download_package(PLUGIN_ID)
    assert result["official"] is True
    assert result["official_declared"] is True
    assert result["sha256"] == market.digest
    assert result["official_reason"] is None
    assert result["transport_secure"] is True
    # 先查详情 → 拿签名 URL → 下载
    assert _FakeClient.calls[0] == f"/api/v1/plugins/{PLUGIN_ID}"


def test_tampered_package_fails_sha_and_download_rejected(market):
    market.set_routes(content=b"not the signed package")
    with pytest.raises(market_client.MarketError) as excinfo:
        market_client.download_package(PLUGIN_ID)
    assert "sha256" in str(excinfo.value)


def test_wrong_signature_downgrades_to_verified(market):
    market.set_routes(signature=_sign(market.private_key, PLUGIN_ID, "9.9.9", market.digest))
    result = market_client.download_package(PLUGIN_ID)
    assert result["official"] is False
    assert "签名" in result["official_reason"]


def test_signature_for_other_plugin_id_rejected(market):
    market.set_routes(signature=_sign(market.private_key, "other_plugin", VERSION, market.digest))
    result = market_client.download_package(PLUGIN_ID)
    assert result["official"] is False


def test_signature_for_other_version_rejected(market):
    market.set_routes(signature=_sign(market.private_key, PLUGIN_ID, "2.0.0", market.digest))
    result = market_client.download_package(PLUGIN_ID)
    assert result["official"] is False


def test_no_public_key_downgrades(market, monkeypatch):
    monkeypatch.setattr(market_client, "market_public_key", lambda: "")
    market.set_routes()
    result = market_client.download_package(PLUGIN_ID)
    assert result["official"] is False
    assert "market_public_key" in result["official_reason"]


def test_bad_public_key_downgrades(market, monkeypatch):
    monkeypatch.setattr(market_client, "market_public_key", lambda: "not-base64!!")
    market.set_routes()
    result = market_client.download_package(PLUGIN_ID)
    assert result["official"] is False
    assert "公钥" in result["official_reason"]


def test_official_without_signature_downgrades(market):
    market.set_routes(official=True, signature="")
    # signature="" 会让 set_routes 重新按默认签名生成；显式置空版本记录
    _FakeClient.routes[f"/api/v1/plugins/{PLUGIN_ID}"]._json["latest"]["official_signature"] = None
    result = market_client.download_package(PLUGIN_ID)
    assert result["official"] is False
    assert "签名" in result["official_reason"]


def test_plaintext_remote_market_never_grants_official(market, monkeypatch):
    monkeypatch.setattr(market_client, "market_url", lambda: "http://market.example")
    market.set_routes(
        url="http://market.example/api/v1/download/demo/1.0.0?exp=1&sig=x"
    )
    result = market_client.download_package(PLUGIN_ID)
    assert result["official"] is False
    assert "https" in result["official_reason"]


def test_http_loopback_market_can_grant_official(market, monkeypatch):
    monkeypatch.setattr(market_client, "market_url", lambda: "http://127.0.0.1:8790")
    market.set_routes(url="http://127.0.0.1:8790/api/v1/download/demo/1.0.0?exp=1&sig=x")
    result = market_client.download_package(PLUGIN_ID)
    assert result["official"] is True


def test_download_url_cross_origin_rejected(market):
    market.set_routes(url="https://attacker.example/api/v1/download/demo/1.0.0?exp=1&sig=x")
    with pytest.raises(market_client.MarketError) as excinfo:
        market_client.download_package(PLUGIN_ID)
    assert "不同源" in str(excinfo.value)
    assert not any("attacker" in call for call in _FakeClient.calls)


def test_market_detail_plugin_id_mismatch_rejected(market):
    market.set_routes(detail_plugin_id="other_plugin")
    with pytest.raises(market_client.MarketError):
        market_client.download_package(PLUGIN_ID)


def test_link_sha_mismatch_rejected(market):
    market.set_routes(link_sha="0" * 64)
    with pytest.raises(market_client.MarketError) as excinfo:
        market_client.download_package(PLUGIN_ID)
    assert "sha256" in str(excinfo.value)


def test_old_version_does_not_inherit_latest_official(market):
    # latest=2.0.0 official，但请求 1.0.0（非 official）
    market.set_routes(
        official=False,
        versions_extra=[
            {
                "version": "2.0.0",
                "sha256": market.digest,
                "official": True,
                "official_signature": _sign(market.private_key, PLUGIN_ID, "2.0.0", market.digest),
            }
        ],
    )
    result = market_client.download_package(PLUGIN_ID, "1.0.0")
    assert result["official"] is False
    assert result["version"] == "1.0.0"


def test_verify_signature_helper_rejects_cross_id_and_version():
    key, public_b64 = _keypair()
    sha = "a" * 64
    signature = base64.b64encode(
        key.sign(f"{PLUGIN_ID}|{VERSION}|{sha}".encode())
    ).decode()
    assert market_client.verify_official_signature(
        plugin_id=PLUGIN_ID, version=VERSION, sha256=sha, signature=signature, public_key=public_b64
    ) == (True, "")
    ok, _reason = market_client.verify_official_signature(
        plugin_id="other", version=VERSION, sha256=sha, signature=signature, public_key=public_b64
    )
    assert ok is False
    ok, _reason = market_client.verify_official_signature(
        plugin_id=PLUGIN_ID, version="2.0.0", sha256=sha, signature=signature, public_key=public_b64
    )
    assert ok is False
