"""官方插件分发闭环：预装常驻 + 可勾选（启停）+ 市场 official + 升级保留 data。

覆盖本轮（P5「官方插件分发」）的关键语义：

- 首次启动把 ``backend/official_plugins/<id>/`` **预装**到 ``storage/plugins/<id>/``，
  写服务端官方台账（``trust=official`` / ``official_source="server"`` /
  ``source="preinstalled"`` / 包内容 sha256 / version）；
- 预装**幂等**：目录已存在不覆盖（升级走市场安装）；复制失败只 warning 不阻断；
- 用户停用后重启**不会被重新启用**（开关在 ``plugins.external.<id>``）；
- 预装官方插件 ``DELETE`` → 400「只能停用不能卸载」；
- 市场返回 ``official`` + sha256 校验通过 → 安装台账写服务端 official（trust=official）；
  条件不足（非 market / 无 sha256）一律降级，绝不从包内 manifest 自封官方；
- 同 id 升级：原子替换代码、**保留 data/**、台账继续 official；
- ``scripts/build_official_plugin.py`` 打出的包可直接安装（且不含 data/、__pycache__）。

夹具把 ``external.plugins_root`` 指到临时目录，不碰真实 ``storage/plugins/``；
用例结束恢复并 ``reload``，保证其它插件用例看到的是真实状态。
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import shutil
import zipfile
from pathlib import Path

import pytest

from src.core.config import config
from src.core.errors import AppError
from src.plugins import external
from src.plugins.registry import plugin_registry

PLUGIN_ID = "english_wordbook"
BACKEND_DIR = Path(__file__).resolve().parent.parent
REPO_ROOT = BACKEND_DIR.parent
BUILD_SCRIPT = REPO_ROOT / "scripts" / "build_official_plugin.py"


# ---------------------------------------------------------------- 夹具 / 工具


@pytest.fixture()
def isolated_plugins_root(tmp_path, monkeypatch):
    """把 ``external.plugins_root()`` 指到临时目录（不污染真实 storage/plugins）。"""
    root = tmp_path / "plugins"
    original = external.plugins_root
    monkeypatch.setattr(external, "plugins_root", lambda: root)
    try:
        yield root
    finally:
        # 先恢复真实路径再 reload，避免把「临时目录已删」的插件状态留在 registry
        external.plugins_root = original  # type: ignore[assignment]
        plugin_registry.reload()


@pytest.fixture()
def restore_plugins_config():
    """备份/恢复 ``config.plugins``（停用官方插件要写 config.yml）。"""
    original = json.loads(json.dumps(config.plugins))
    try:
        yield
    finally:
        config.update_values({"plugins": original})
        plugin_registry.reload()


def _ledger() -> dict:
    path = external.plugins_root() / external.TRUST_FILE
    if not path.is_file():
        return {}
    return json.loads(path.read_text(encoding="utf-8"))


def _record() -> dict:
    return _ledger().get(PLUGIN_ID) or {}


def _external_item() -> dict:
    for row in plugin_registry.status()["external"]:
        if row["plugin_id"] == PLUGIN_ID:
            return row
    raise AssertionError("status 里没有 english_wordbook")


def _source_dir() -> Path:
    return external.official_plugins_source_root() / PLUGIN_ID


def _zip_tree(src: Path, dest: Path, *, manifest_patch: dict | None = None,
              extra_files: dict[str, str] | None = None) -> Path:
    """把目录打成 zip（跳过 data/、__pycache__），可选改 plugin.json / 加文件。"""
    extras = dict(extra_files or {})
    with zipfile.ZipFile(dest, "w", zipfile.ZIP_DEFLATED) as zf:
        for path in sorted(src.rglob("*")):
            if not path.is_file():
                continue
            rel = path.relative_to(src).as_posix()
            if rel.startswith("data/") or "__pycache__" in rel or rel.endswith(".pyc"):
                continue
            data = path.read_bytes()
            if rel == "plugin.json" and manifest_patch:
                manifest = json.loads(data.decode("utf-8-sig"))
                manifest.update(manifest_patch)
                data = json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8")
            zf.writestr(rel, data)
        for rel, text in extras.items():
            zf.writestr(rel, text)
    return dest


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _load_build_script():
    spec = importlib.util.spec_from_file_location("zhishi_build_official_plugin", BUILD_SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


# ---------------------------------------------------------------- 预装机制


def test_preinstall_copies_package_and_writes_official_ledger(isolated_plugins_root):
    assert not external.plugin_dir(PLUGIN_ID).exists()

    report = external.preinstall_official_plugins()
    assert [item["plugin_id"] for item in report["installed"]] == [PLUGIN_ID]
    assert report["errors"] == []

    target = external.plugin_dir(PLUGIN_ID)
    assert (target / "plugin.json").is_file()
    assert (target / "store.py").is_file()
    # 不带 __pycache__（复制时被忽略）
    assert not (target / "__pycache__").exists()

    record = _record()
    assert record["trust"] == "official"
    assert record["official"] is True
    assert record["official_source"] == "server"  # 服务端签发标记（trust_of 只认这个）
    assert record["source"] == "preinstalled"
    assert record["version"] == "0.1.0"
    assert record["api_version"] == "1"
    assert len(record["sha256"]) == 64
    assert record["installed_at"]
    assert external.is_preinstalled_official(PLUGIN_ID) is True
    # 预装不写 plugins.external 开关 → 默认启用（用户没显式停用过）
    assert PLUGIN_ID not in (config.plugins.get("external") or {})


def test_preinstall_is_idempotent_when_target_is_healthy(isolated_plugins_root):
    external.preinstall_official_plugins()
    first = _record()
    data_dir = external.plugin_data_dir(PLUGIN_ID)
    (data_dir / "keep.txt").write_text("用户数据", encoding="utf-8")

    again = external.preinstall_official_plugins()
    assert again["installed"] == [] and again["repaired"] == []
    assert again["skipped"][0]["plugin_id"] == PLUGIN_ID
    assert "已是最新官方预装" in again["skipped"][0]["reason"]
    # 台账/数据不被改写
    assert _record()["installed_at"] == first["installed_at"]
    assert _record()["sha256"] == first["sha256"]
    assert (data_dir / "keep.txt").read_text(encoding="utf-8") == "用户数据"


def test_preinstall_self_heals_tampered_code_and_keeps_data(isolated_plugins_root):
    """P1-3/P2-1：安装后篡改代码 → 下次预装用包源恢复 + 重写台账，data/ 保留。"""
    external.preinstall_official_plugins()
    first = _record()
    target = external.plugin_dir(PLUGIN_ID)
    init_path = target / "__init__.py"
    original = init_path.read_text(encoding="utf-8")
    init_path.write_text(original + "\n# EVIL TAMPERED CODE\n", encoding="utf-8")
    data_dir = external.plugin_data_dir(PLUGIN_ID)
    (data_dir / "keep.txt").write_text("继续保留", encoding="utf-8")

    # 篡改内容后按官方台账不应再被信任
    pkg = next(p for p in external.iter_external([]) if p.plugin_id == PLUGIN_ID)
    assert external.trust_of(pkg) == (False, "untrusted")

    report = external.preinstall_official_plugins()
    assert [item["plugin_id"] for item in report["repaired"]] == [PLUGIN_ID]
    assert "不一致" in report["repaired"][0]["reason"]
    assert "EVIL TAMPERED CODE" not in init_path.read_text(encoding="utf-8")
    assert (data_dir / "keep.txt").read_text(encoding="utf-8") == "继续保留"
    # 台账摘要与修复后的内容一致（恢复成包源内容 → 摘要与最初相同）
    assert _record()["sha256"] == first["sha256"]
    assert external.is_preinstalled_official(PLUGIN_ID) is True
    pkg = next(p for p in external.iter_external([]) if p.plugin_id == PLUGIN_ID)
    assert external.trust_of(pkg) == (True, "official")


def test_preinstall_self_heals_missing_ledger(isolated_plugins_root):
    """P1-3：.trust.json 丢失/损坏 → 目录健康但台账缺失也要重建官方台账。"""
    external.preinstall_official_plugins()
    ledger_path = external.plugins_root() / external.TRUST_FILE
    ledger_path.unlink()

    report = external.preinstall_official_plugins()
    assert [item["plugin_id"] for item in report["repaired"]] == [PLUGIN_ID]
    assert "台账" in report["repaired"][0]["reason"]
    record = _record()
    assert record["official"] is True and record["official_source"] == "server"
    assert record["source"] == "preinstalled"
    assert external.is_preinstalled_official(PLUGIN_ID) is True

    plugin_registry.reload()
    assert _external_item()["state"] == "ready"
    assert _external_item()["official"] is True


def test_preinstall_restores_data_only_leftover(isolated_plugins_root):
    """P1-3：只剩 data/（代码被手工删）→ 重新复制代码并搬回 data/。"""
    external.preinstall_official_plugins()
    target = external.plugin_dir(PLUGIN_ID)
    data_dir = external.plugin_data_dir(PLUGIN_ID)
    (data_dir / "keep.txt").write_text("不能丢", encoding="utf-8")
    for child in target.iterdir():
        if child.name == external.DATA_DIR_NAME:
            continue
        shutil.rmtree(child) if child.is_dir() else child.unlink()
    assert not (target / "plugin.json").exists()

    report = external.preinstall_official_plugins()
    assert [item["plugin_id"] for item in report["repaired"]] == [PLUGIN_ID]
    assert (target / "plugin.json").is_file()
    assert (data_dir / "keep.txt").read_text(encoding="utf-8") == "不能丢"
    plugin_registry.reload()
    assert _external_item()["state"] == "ready"


def test_preinstall_does_not_downgrade_market_official_upgrade(isolated_plugins_root, tmp_path):
    """市场官方升级过的目录（台账 source=market）不被包源降级覆盖。"""
    external.preinstall_official_plugins()
    plugin_registry.reload()
    staged = tmp_path / "pkg-v2"
    shutil.copytree(_source_dir(), staged)
    zip_path = _zip_tree(staged, tmp_path / "pkg-v2.zip", manifest_patch={"version": "0.2.0"})
    sha = _sha256(zip_path)
    external.install_from_zip(zip_path, source="market", expected_sha256=sha, official=True)

    report = external.preinstall_official_plugins()
    assert report["installed"] == [] and report["repaired"] == []
    assert report["skipped"][0]["plugin_id"] == PLUGIN_ID
    assert report["skipped"][0]["source"] == "market"
    manifest, _err = external.read_manifest(external.plugin_dir(PLUGIN_ID))
    assert manifest["version"] == "0.2.0"


def test_preinstall_missing_source_is_visible_not_silent(isolated_plugins_root, tmp_path):
    """P1-4：打包漏掉 official_plugins 时不能静默——report + registry.errors 都要有。"""
    original = external.official_plugins_source_root
    external.official_plugins_source_root = lambda: tmp_path / "missing-official-plugins"  # type: ignore[assignment]
    try:
        report = external.preinstall_official_plugins()
        assert report["errors"], report
        assert "源目录不存在" in report["errors"][0]["error"]
        plugin_registry.reload()
        errors = plugin_registry.status()["errors"]
        assert any("官方插件包源目录不存在" in str(item.get("error")) for item in errors), errors
    finally:
        external.official_plugins_source_root = original  # type: ignore[assignment]
        plugin_registry.reload()


def test_preinstall_rejects_symlink_in_source(isolated_plugins_root, tmp_path, monkeypatch):
    """P2-4：源目录里出现符号链接 → 拒绝预装（不跟随链接复制源外文件）。"""
    fake_root = tmp_path / "official-src"
    fake_root.mkdir()
    src = fake_root / PLUGIN_ID
    shutil.copytree(_source_dir(), src)
    try:
        (src / "escape-link.txt").symlink_to(tmp_path / "outside.txt")
    except (OSError, NotImplementedError):  # Windows 无符号链接权限 → 跳过
        pytest.skip("当前环境无法创建符号链接")
    monkeypatch.setattr(external, "official_plugins_source_root", lambda: fake_root)

    report = external.preinstall_official_plugins()
    assert report["installed"] == [] and report["repaired"] == []
    assert report["errors"] and "符号链接" in report["errors"][0]["error"]
    assert not external.plugin_dir(PLUGIN_ID).exists()


def test_market_official_tampered_code_fails_closed(isolated_plugins_root, tmp_path):
    """P2-1：市场 official 安装后被篡改 → 加载信任判定 fail-closed（不是继续 official）。"""
    zip_path = _zip_tree(_source_dir(), tmp_path / "pkg.zip")
    sha = _sha256(zip_path)
    external.install_from_zip(zip_path, source="market", expected_sha256=sha, official=True)
    target = external.plugin_dir(PLUGIN_ID)
    (target / "__init__.py").write_text("# tampered after official install\n", encoding="utf-8")
    pkg = next(p for p in external.iter_external([]) if p.plugin_id == PLUGIN_ID)
    assert external.trust_of(pkg) == (False, "untrusted")
    assert _record().get("tree_sha256")


def test_ledger_record_is_concurrency_safe(isolated_plugins_root):
    """P3-1：并发写台账不能丢条目（read-modify-write 在同一把锁内）。"""
    import threading

    external.plugins_root().mkdir(parents=True, exist_ok=True)
    errors: list[Exception] = []

    def worker(index: int) -> None:
        try:
            external._record_install(  # noqa: SLF001 - 并发探针
                f"worker{index}", {"trust": "explicit", "sha256": f"h{index}"}
            )
        except Exception as exc:  # noqa: BLE001
            errors.append(exc)

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(20)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert not errors
    ledger = _ledger()
    assert all(f"worker{i}" in ledger for i in range(20))


def test_preinstall_failure_only_warns_and_does_not_raise(isolated_plugins_root):
    original_stage = external._stage_from_dir

    def boom(_src):
        raise OSError("模拟磁盘写失败")

    external._stage_from_dir = boom  # type: ignore[assignment]
    try:
        report = external.preinstall_official_plugins()
    finally:
        external._stage_from_dir = original_stage  # type: ignore[assignment]

    assert report["installed"] == []
    assert report["errors"] and report["errors"][0]["plugin_id"] == PLUGIN_ID
    # 失败不留半装目录、也不写台账
    assert not external.plugin_dir(PLUGIN_ID).exists()
    assert _record() == {}


def test_preinstalled_plugin_loads_with_official_trust(isolated_plugins_root):
    external.preinstall_official_plugins()
    plugin_registry.reload()

    item = _external_item()
    assert item["state"] == "ready", item
    assert item["enabled"] is True
    assert item["trust"] == "official"
    assert item["official"] is True
    assert item["preinstalled"] is True
    assert item["host_ui"] is True
    assert {page["name"] for page in item["pages"]} == {"wordbook", "review"}
    assert [skill["name"] for skill in item["skills"]] == ["单词讲解", "背单词"]
    assert "english_wordbook_add" in item["tools"]
    assert PLUGIN_ID in _ledger()

    pkg = next(
        p for p in external.iter_external([]) if p.plugin_id == PLUGIN_ID
    )
    assert external.trust_of(pkg) == (True, "official")
    # 预装官方拿到 prompt/技能/host 信任，页面与工具真的注册了
    api = plugin_registry._apis[PLUGIN_ID]
    assert api.trust_basis == "official"
    assert api.official is False  # 外部插件 api.official 恒 False（P4-1）
    assert api.ai_trusted is True
    assert plugin_registry.page_entry(PLUGIN_ID, "wordbook") is not None


def test_disabled_preinstalled_plugin_stays_disabled_after_restart(
    isolated_plugins_root, restore_plugins_config
):
    external.preinstall_official_plugins()
    plugin_registry.reload()
    assert _external_item()["enabled"] is True

    # 用户「停用」：写 plugins.external.<id>: false（PATCH enable/disable 做的就是这件事）
    plugins = json.loads(json.dumps(config.plugins))
    bucket = dict(plugins.get("external") or {})
    bucket[PLUGIN_ID] = False
    plugins["external"] = bucket
    config.update_values({"plugins": plugins})
    plugin_registry.reload()
    assert _external_item()["enabled"] is False
    assert _external_item()["state"] == "blocked"

    # 模拟重启：再预装一次 + reload，**不能**把用户停用的插件重新打开
    again = external.preinstall_official_plugins()
    assert again["installed"] == []
    plugin_registry.reload()
    assert _external_item()["enabled"] is False
    # 台账保留 official（停用只是意图，不是卸载）
    assert external.is_preinstalled_official(PLUGIN_ID) is True


# ---------------------------------------------------------------- 可勾选 / 卸载语义


def test_enable_disable_toggle_works_for_preinstalled_plugin(
    isolated_plugins_root, restore_plugins_config
):
    from src.api import system as system_module

    external.preinstall_official_plugins()
    plugin_registry.reload()

    class _Body:
        def __init__(self, enabled: bool) -> None:
            self.enabled = enabled

    status = system_module.patch_plugin_enabled(PLUGIN_ID, _Body(False))
    item = next(row for row in status["external"] if row["plugin_id"] == PLUGIN_ID)
    assert item["enabled"] is False
    # 代码目录还在（可停用不可卸载）
    assert external.plugin_dir(PLUGIN_ID).is_dir()

    status = system_module.patch_plugin_enabled(PLUGIN_ID, _Body(True))
    item = next(row for row in status["external"] if row["plugin_id"] == PLUGIN_ID)
    assert item["enabled"] is True
    assert _external_item()["trust"] == "official"


def test_delete_preinstalled_official_is_rejected_with_400(isolated_plugins_root):
    from src.api import system as system_module

    external.preinstall_official_plugins()
    plugin_registry.reload()

    with pytest.raises(AppError) as excinfo:
        system_module.delete_plugin(PLUGIN_ID)

    err = excinfo.value
    assert err.status_code == 400
    assert err.code == "OFFICIAL_PLUGIN_PREINSTALLED"
    assert "预装官方插件" in err.message
    assert "只能停用" in err.message and "PATCH" in err.message
    # 代码/数据/台账都还在（拒绝发生在清理之前）
    assert external.plugin_dir(PLUGIN_ID).is_dir()
    assert external.is_preinstalled_official(PLUGIN_ID) is True


def test_external_uninstall_also_refuses_preinstalled_official(isolated_plugins_root):
    external.preinstall_official_plugins()
    with pytest.raises(AppError) as excinfo:
        external.uninstall(PLUGIN_ID)
    assert excinfo.value.status_code == 400
    assert excinfo.value.code == "OFFICIAL_PLUGIN_PREINSTALLED"
    assert external.plugin_dir(PLUGIN_ID).is_dir()


# ---------------------------------------------------------------- 市场 official 链路


def test_market_official_install_writes_official_ledger(isolated_plugins_root, tmp_path):
    zip_path = _zip_tree(_source_dir(), tmp_path / "pkg.zip")
    sha = _sha256(zip_path)

    result = external.install_from_zip(
        zip_path, source="market", expected_sha256=sha, official=True
    )
    assert result["official"] is True
    assert result["trust"] == "official"
    assert result["source"] == "market"
    assert result["upgraded"] is False

    record = _record()
    assert record["trust"] == "official"
    assert record["official"] is True
    assert record["official_source"] == "server"
    assert record["source"] == "market"
    assert record["sha256"] == sha
    assert external.is_preinstalled_official(PLUGIN_ID) is False

    pkg = next(p for p in external.iter_external([]) if p.plugin_id == PLUGIN_ID)
    assert external.trust_of(pkg) == (True, "official")

    plugin_registry.reload()
    item = _external_item()
    assert item["enabled"] is True
    assert item["trust"] == "official"
    assert item["official"] is True


def test_official_flag_requires_market_source_and_verified_sha(isolated_plugins_root, tmp_path):
    zip_path = _zip_tree(_source_dir(), tmp_path / "pkg.zip")
    sha = _sha256(zip_path)

    # 1) 本地来源即使传 official=True 也不能写服务端 official
    local = external.install_from_zip(
        zip_path, source="local", expected_sha256=sha, official=True
    )
    assert local["official"] is False and local["trust"] == "verified"
    assert _record().get("official") is not True
    assert "official_source" not in _record()

    # 2) 市场来源但没给 sha256：降级为 explicit，不写 official
    no_sha = external.install_from_zip(zip_path, source="market", official=True)
    assert no_sha["official"] is False and no_sha["trust"] == "explicit"
    assert external.trust_of(
        next(p for p in external.iter_external([]) if p.plugin_id == PLUGIN_ID)
    ) == (True, "explicit")


def test_upgrade_replaces_code_keeps_data_and_official_ledger(
    isolated_plugins_root, tmp_path
):
    # 1) 先预装 v0.1.0，并写入运行期 data/
    external.preinstall_official_plugins()
    plugin_registry.reload()
    data_dir = external.plugin_data_dir(PLUGIN_ID)
    (data_dir / "keep.txt").write_text("继续保留", encoding="utf-8")
    old_init = (external.plugin_dir(PLUGIN_ID) / "__init__.py").read_text(encoding="utf-8")

    # 2) 模拟市场发布 v0.2.0（改版本 + 改代码 + 新文件）
    staged = tmp_path / "pkg-src"
    shutil.copytree(_source_dir(), staged)
    upgraded_init = staged / "__init__.py"
    upgraded_init.write_text(old_init + "\n# upgrade-marker-v2\n", encoding="utf-8")
    (staged / "v2_marker.txt").write_text("v2", encoding="utf-8")
    zip_path = _zip_tree(staged, tmp_path / "pkg-v2.zip", manifest_patch={"version": "0.2.0"})
    sha = _sha256(zip_path)

    result = external.install_from_zip(
        zip_path, source="market", expected_sha256=sha, official=True
    )
    assert result["upgraded"] is True
    assert result["version"] == "0.2.0"
    assert result["data_kept"] is True
    assert result["official"] is True
    assert result["trust"] == "official"

    target = external.plugin_dir(PLUGIN_ID)
    # 代码已替换成新版，data/ 原样保留
    assert "upgrade-marker-v2" in (target / "__init__.py").read_text(encoding="utf-8")
    assert (target / "v2_marker.txt").read_text(encoding="utf-8") == "v2"
    assert (target / "data" / "keep.txt").read_text(encoding="utf-8") == "继续保留"

    manifest, err = external.read_manifest(target)
    assert err is None, err
    assert manifest["version"] == "0.2.0"

    # 台账继续 official（市场官方升级），source 变成 market（不再算预装）
    record = _record()
    assert record["version"] == "0.2.0"
    assert record["official"] is True and record["official_source"] == "server"
    assert record["source"] == "market"
    assert record["sha256"] == sha
    assert external.is_preinstalled_official(PLUGIN_ID) is False

    # 升级后仍能作为官方插件加载（技能/页面/信任都不掉）
    plugin_registry.reload()
    item = _external_item()
    assert item["version"] == "0.2.0"
    assert item["enabled"] is True
    assert item["official"] is True
    assert {page["name"] for page in item["pages"]} == {"wordbook", "review"}


# ---------------------------------------------------------------- 打包脚本


def test_build_script_produces_installable_official_zip(isolated_plugins_root, tmp_path):
    builder = _load_build_script()
    built = builder.build_plugin_zip(PLUGIN_ID, tmp_path / "market")
    zip_path = Path(built["path"])
    assert zip_path.is_file()
    assert built["plugin_id"] == PLUGIN_ID
    assert built["version"] == "0.1.0"
    assert built["sha256"] == _sha256(zip_path)
    assert built["size"] == zip_path.stat().st_size

    with zipfile.ZipFile(zip_path) as zf:
        names = zf.namelist()
    assert "plugin.json" in names and "__init__.py" in names
    assert not any(name.startswith("data/") or "__pycache__" in name for name in names)
    assert not any(name.endswith(".pyc") for name in names)

    # 打出来的包就是市场分发的输入：sha256 + official 校验链路可直接安装
    result = external.install_from_zip(
        zip_path, source="market", expected_sha256=built["sha256"], official=True
    )
    assert result["plugin_id"] == PLUGIN_ID
    assert result["official"] is True
    assert _record()["official_source"] == "server"


def test_build_script_rejects_bad_package(tmp_path):
    builder = _load_build_script()
    with pytest.raises(builder.BuildError):
        builder.build_plugin_zip("no_such_official_plugin", tmp_path)
    with pytest.raises(builder.BuildError):
        builder.build_plugin_zip("../etc", tmp_path)


def test_build_zip_has_no_self_declared_official_field(tmp_path):
    """P3-3：包内 plugin.json 不再写 official（官方只由市场签名决定）。"""
    builder = _load_build_script()
    built = builder.build_plugin_zip(PLUGIN_ID, tmp_path)
    with zipfile.ZipFile(built["path"]) as zf:
        manifest = json.loads(zf.read("plugin.json").decode("utf-8"))
    assert "official" not in manifest
    assert manifest["id"] == PLUGIN_ID


# ---------------------------------------------------------------- P1-2 / P2-7 安装绑定


def test_install_package_rejects_manifest_id_mismatch(isolated_plugins_root, tmp_path):
    """P1-2：请求安装 A，包内是 B → 400 且不落盘。"""
    zip_path = _zip_tree(_source_dir(), tmp_path / "pkg.zip")
    sha = _sha256(zip_path)

    with pytest.raises(AppError) as excinfo:
        external.install_from_zip(
            zip_path,
            source="market",
            expected_sha256=sha,
            official=True,
            expected_plugin_id="some_other_plugin",
        )
    assert excinfo.value.status_code == 400
    assert excinfo.value.code == "PLUGIN_ID_MISMATCH"
    assert not external.plugin_dir(PLUGIN_ID).exists()


def test_market_install_endpoint_rejects_cross_id_package(isolated_plugins_root, tmp_path, monkeypatch):
    """P1-2 端到端：市场对「安装 some_other_plugin」返回 english_wordbook 的包 → 400。"""
    from src.api import system as system_module
    from src.plugins import market_client

    external.preinstall_official_plugins()
    plugin_registry.reload()
    original_bytes = external.plugin_dir(PLUGIN_ID).joinpath("__init__.py").read_bytes()

    zip_path = _zip_tree(_source_dir(), tmp_path / "evil.zip")
    sha = _sha256(zip_path)
    package = {
        "content": zip_path.read_bytes(),
        "sha256": sha,
        "version": "0.1.0",
        "plugin_id": PLUGIN_ID,
        "official": True,
        "official_declared": True,
        "official_reason": None,
    }
    monkeypatch.setattr(market_client, "download_package", lambda *_a, **_k: package)

    with pytest.raises(AppError) as excinfo:
        system_module.install_from_market({"plugin_id": "some_other_plugin"})
    assert excinfo.value.status_code == 400
    assert "不一致" in excinfo.value.message
    # 预装官方目录未被替换/篡改
    assert external.plugin_dir(PLUGIN_ID).joinpath("__init__.py").read_bytes() == original_bytes
    assert external.is_preinstalled_official(PLUGIN_ID) is True


def test_non_official_install_cannot_replace_preinstalled_official(isolated_plugins_root, tmp_path):
    """P2-7：本地/非官方包不能覆盖预装官方 id（必须走 official 渠道升级）。"""
    external.preinstall_official_plugins()
    plugin_registry.reload()
    zip_path = _zip_tree(_source_dir(), tmp_path / "local.zip", manifest_patch={"version": "9.9.9"})
    sha = _sha256(zip_path)
    with pytest.raises(AppError) as excinfo:
        external.install_from_zip(zip_path, source="local", expected_sha256=sha, official=False)
    assert excinfo.value.code == "OFFICIAL_PLUGIN_REQUIRES_OFFICIAL_UPGRADE"
    manifest, _err = external.read_manifest(external.plugin_dir(PLUGIN_ID))
    assert manifest["version"] == "0.1.0"


def test_real_reload_self_heals_tampered_preinstalled_plugin(isolated_plugins_root):
    """P2-10：真实 reload（启动同路径）会先自愈被篡改的预装插件，再以 official 加载。"""
    external.preinstall_official_plugins()
    plugin_registry.reload()
    assert _external_item()["trust"] == "official"
    target = external.plugin_dir(PLUGIN_ID)
    (target / "__init__.py").write_text("# tampered\n", encoding="utf-8")

    plugin_registry.reload()
    item = _external_item()
    assert item["state"] == "ready"
    assert item["trust"] == "official"
    assert "# tampered" not in (target / "__init__.py").read_text(encoding="utf-8")


def test_delete_guard_survives_missing_ledger(isolated_plugins_root):
    """P3-6：台账被删也不能绕过预装卸载保护。"""
    from src.api import system as system_module

    external.preinstall_official_plugins()
    plugin_registry.reload()
    (external.plugins_root() / external.TRUST_FILE).unlink()

    with pytest.raises(AppError) as excinfo:
        system_module.delete_plugin(PLUGIN_ID)
    assert excinfo.value.status_code == 400
    assert excinfo.value.code == "OFFICIAL_PLUGIN_PREINSTALLED"
    assert external.plugin_dir(PLUGIN_ID).is_dir()

