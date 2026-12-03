"""skills 机制：``SKILL.md`` 解析 + 两级加载 + 插件自带 + 容错。

重点验四件容易悄悄坏掉的事：

1. **两级加载**：扫描阶段只读 frontmatter（正文一个字都不读），
   ``use_skill`` 调到时才读正文——这是「几十个 skill 也不会把提示词吃穿」的前提；
2. **插件自带的 skill 跟着插件启停**：不传插件目录就一个都不出现；
3. **容错**：一个文件坏了（缺 frontmatter / 坏 YAML / 缺 name）只记一条错误，
   其它 skill 照常加载；目录不存在静默返回空列表；
4. **提示词里只有摘要**，正文只在 ``use_skill`` 的返回值里。

全部用临时目录，不碰 ``backend/skills/`` 和真实 ``storage/``。
"""

from __future__ import annotations

from pathlib import Path

import pytest

from src.plugins import skills

BODY_MARK = "正文里的独有标记-8f3a"


@pytest.fixture(autouse=True)
def clean_skill_registry():
    """每个用例一份干净的注册表（别让上一个用例的 skill 串味）。"""
    skills.skill_registry.clear()
    try:
        yield skills.skill_registry
    finally:
        skills.skill_registry.clear()


def _write(path: Path, text: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return path


def _make_skill(
    root: Path,
    skill_id: str,
    *,
    frontmatter: str | None = "name: 讲解一道题\ndescription: 按四段讲一道题",
    body: str = f"## 步骤\n1. 先确认题面\n\n{BODY_MARK}\n",
    filename: str = "SKILL.md",
) -> Path:
    """在 ``root/<skill_id>/<filename>`` 造一个 skill 文件。"""
    text = body if frontmatter is None else f"---\n{frontmatter}\n---\n\n{body}"
    if filename == "SKILL.md":
        return _write(root / skill_id / filename, text)
    return _write(root / f"{skill_id}{filename}", text)


def _load(tmp_path: Path, **kwargs):
    """只扫一个临时 user 目录（内置目录指向不存在的路径，避免读到 backend/skills）。"""
    kwargs.setdefault("bundled_root", tmp_path / "no-bundled")
    return skills.skill_registry.load(**kwargs)


# ---- 1. frontmatter 解析 ----


def test_parse_frontmatter_ok():
    text = (
        "---\n"
        "name: 讲解一道题\n"
        "description: 按「考点 → 思路 → 步骤 → 易错点」讲\n"
        "when_to_use: 用户问「这题怎么做的」\n"
        "version: 1.0.0\n"
        "allowed_tools: [read_question, get_note]\n"
        "---\n\n## 步骤\n1. 先确认题目内容\n"
    )
    data, err = skills.parse_frontmatter(text)
    assert err is None
    assert data["name"] == "讲解一道题"
    assert data["allowed_tools"] == ["read_question", "get_note"]

    _fm, body = skills.split_frontmatter(text)
    assert body.startswith("## 步骤")
    assert "name:" not in body


def test_parse_frontmatter_bad_yaml():
    data, err = skills.parse_frontmatter("---\nname: [没闭合\n---\n正文\n")
    assert data is None
    assert "YAML" in err


def test_parse_frontmatter_not_a_mapping():
    data, err = skills.parse_frontmatter("---\n- 列表\n- 不是键值对\n---\n正文\n")
    assert data is None
    assert "键值对" in err


def test_parse_frontmatter_missing_fence():
    data, err = skills.parse_frontmatter("# 直接就是正文\n没有 frontmatter\n")
    assert data is None
    assert "缺少 frontmatter" in err


def test_parse_frontmatter_unclosed():
    data, err = skills.parse_frontmatter("---\nname: 讲题\n\n## 正文\n")
    assert data is None
    assert "没有结束" in err


def test_frontmatter_empty_is_not_an_error():
    """空 frontmatter 不算 YAML 错误，缺字段由上层判（错误信息更准确）。"""
    data, err = skills.parse_frontmatter("---\n---\n正文\n")
    assert err is None
    assert data == {}


def test_missing_name_is_skipped(tmp_path):
    _make_skill(tmp_path / "u", "noname", frontmatter="description: 只有描述没有 name")
    _load(tmp_path, user_root=tmp_path / "u")

    assert skills.skill_registry.skills() == []
    errors = skills.skill_registry.errors()
    assert len(errors) == 1
    assert "name" in errors[0]["error"]
    assert errors[0]["skill_id"] == "noname"


def test_allowed_tools_accepts_comma_string(tmp_path):
    _make_skill(
        tmp_path / "u",
        "comma",
        frontmatter="name: 逗号写法\nallowed_tools: search_questions，search_knowledge_base",
    )
    _load(tmp_path, user_root=tmp_path / "u")

    skill = skills.skill_registry.get("comma")
    assert skill.allowed_tools == ("search_questions", "search_knowledge_base")


def test_version_number_is_text(tmp_path):
    _make_skill(tmp_path / "u", "ver", frontmatter="name: 版本\nversion: 1.0")
    _load(tmp_path, user_root=tmp_path / "u")
    assert skills.skill_registry.get("ver").version == "1.0"


# ---- 2. 两级加载 ----


def test_scan_reads_only_frontmatter(tmp_path, monkeypatch):
    """扫描阶段**不读正文**；``body()`` 调到时才读盘。"""
    root = tmp_path / "u"
    _make_skill(root, "heavy", body="## 步骤\n" + (BODY_MARK + "\n") * 2000)

    reads: list[Path] = []
    real_read_text = Path.read_text

    def spy(self, *args, **kwargs):
        reads.append(Path(self))
        return real_read_text(self, *args, **kwargs)

    monkeypatch.setattr(Path, "read_text", spy)

    _load(tmp_path, user_root=root)
    assert reads == [], "扫描阶段读了正文（两级加载失效）"

    skill = skills.skill_registry.get("heavy")
    assert skill.description == "按四段讲一道题"

    body = skill.body()
    assert BODY_MARK in body
    assert reads and reads[-1].name == "SKILL.md", "正文该在 body() 时才读"


def test_body_fence_does_not_confuse_parser(tmp_path):
    """正文里再出现 ``---`` 和坏 YAML，也不能影响 frontmatter 解析（只读了文件头）。"""
    body = "## 正文\n\n---\nname: [这是正文里的假 frontmatter\n---\n\n" + BODY_MARK
    _make_skill(tmp_path / "u", "tricky", frontmatter="name: 正常名字", body=body)
    _load(tmp_path, user_root=tmp_path / "u")

    skill = skills.skill_registry.get("tricky")
    assert skill is not None
    assert skill.name == "正常名字"
    assert BODY_MARK in skill.body()


def test_skill_dataclass_has_no_body_field(tmp_path):
    """摘要对象里不存正文（省内存，也防止有人把正文塞进提示词）。"""
    _make_skill(tmp_path / "u", "x")
    _load(tmp_path, user_root=tmp_path / "u")

    skill = skills.skill_registry.get("x")
    assert not hasattr(skill, "_body")
    assert "body" not in skill.summary()
    assert BODY_MARK not in str(skill.summary())


def test_empty_body_still_injected(tmp_path):
    """正文为空 → 摘要照常注入，``use_skill`` 返回一句人话。"""
    _make_skill(tmp_path / "u", "empty", frontmatter="name: 只有摘要", body="")
    _load(tmp_path, user_root=tmp_path / "u")

    section = skills.skill_registry.prompt_section()
    assert "只有摘要" in section
    text = skills.skill_registry.read("empty")
    assert "只有摘要" in text
    assert "没有正文" in text


# ---- 3. 插件自带的 skill ----


def test_plugin_skills_load_with_plugin(tmp_path):
    plugin_dir = tmp_path / "plugins" / "writing"
    _make_skill(
        plugin_dir / "skills",
        "check_essay",
        frontmatter="name: 批改作文\ndescription: 按三项打分",
    )

    _load(tmp_path, user_root=tmp_path / "none", plugin_roots=[("writing", plugin_dir)])
    skill = skills.skill_registry.get("check_essay")
    assert skill is not None
    assert skill.source == "plugin"
    assert skill.plugin_id == "writing"
    assert "批改作文" in skills.skill_registry.prompt_section()


def test_plugin_skills_disappear_when_plugin_disabled(tmp_path):
    """插件停用 = 不传它的目录 → 它的 skill 一个都不在（这是「跟着插件启停」）。"""
    plugin_dir = tmp_path / "plugins" / "writing"
    _make_skill(plugin_dir / "skills", "check_essay", frontmatter="name: 批改作文")

    _load(tmp_path, user_root=tmp_path / "none", plugin_roots=[])
    assert skills.skill_registry.get("check_essay") is None
    assert skills.skill_registry.prompt_section() == ""


def test_plugin_skill_collision_is_recorded(tmp_path):
    """插件 skill 和用户 skill 撞名：用户版优先，插件版记一条错误。"""
    _make_skill(tmp_path / "u", "same", frontmatter="name: 用户版")
    plugin_dir = tmp_path / "plugins" / "p1"
    _make_skill(plugin_dir / "skills", "same", frontmatter="name: 插件版")

    _load(tmp_path, user_root=tmp_path / "u", plugin_roots=[("p1", plugin_dir)])
    assert skills.skill_registry.get("same").name == "用户版"
    errors = skills.skill_registry.errors()
    assert len(errors) == 1
    assert "同名" in errors[0]["error"]


def test_user_skill_overrides_bundled(tmp_path):
    """用户版可以覆盖内置版（改内置行为不用改代码），而且**不算错误**。"""
    _make_skill(tmp_path / "b", "explain", frontmatter="name: 内置版")
    _make_skill(tmp_path / "u", "explain", frontmatter="name: 我的版本")

    _load(tmp_path, user_root=tmp_path / "u", bundled_root=tmp_path / "b")
    assert skills.skill_registry.get("explain").name == "我的版本"
    assert skills.skill_registry.errors() == []


def test_flat_md_file_is_a_skill(tmp_path):
    """``skills/xxx.md`` 这种顺手写法也认；README 不算 skill。"""
    _make_skill(tmp_path / "u", "flat", frontmatter="name: 平铺写法", filename=".md")
    _write(tmp_path / "u" / "README.md", "# 目录说明\n")
    _load(tmp_path, user_root=tmp_path / "u")

    assert [s.skill_id for s in skills.skill_registry.skills()] == ["flat"]
    assert skills.skill_registry.errors() == []


# ---- 4. 容错 ----


def test_broken_file_does_not_break_others(tmp_path):
    root = tmp_path / "u"
    _make_skill(root, "good_one", frontmatter="name: 好的")
    _make_skill(root, "bad_yaml", frontmatter="name: [没闭合")
    _make_skill(root, "no_frontmatter", frontmatter=None)
    _write(root / "no_name" / "SKILL.md", "---\ndescription: 没 name\n---\n正文\n")

    _load(tmp_path, user_root=root)

    assert [s.skill_id for s in skills.skill_registry.skills()] == ["good_one"]
    assert len(skills.skill_registry.errors()) == 3
    assert {e["skill_id"] for e in skills.skill_registry.errors()} == {
        "bad_yaml",
        "no_frontmatter",
        "no_name",
    }


def test_missing_dir_is_silent(tmp_path):
    _load(
        tmp_path,
        user_root=tmp_path / "根本不存在",
        bundled_root=tmp_path / "也不存在",
        plugin_roots=[("p1", tmp_path / "plugins" / "p1")],
    )
    assert skills.skill_registry.skills() == []
    assert skills.skill_registry.errors() == []
    assert skills.skill_registry.prompt_section() == ""


def test_bad_skill_id_is_skipped(tmp_path):
    """目录名含空格/斜杠这类字符不能当 skill_id（提示词里要用它当标识）。"""
    _make_skill(tmp_path / "u", "有 空格", frontmatter="name: 坏 id")
    _load(tmp_path, user_root=tmp_path / "u")

    assert skills.skill_registry.skills() == []
    assert "skill_id" in skills.skill_registry.errors()[0]["error"]


def test_errors_do_not_raise_from_use_skill(tmp_path):
    _make_skill(tmp_path / "u", "ok", frontmatter="name: 好的")
    _load(tmp_path, user_root=tmp_path / "u")

    assert "没有这个技能" in skills.use_skill("不存在")
    assert "要传技能 id" in skills.use_skill("")
    assert "好的" in skills.use_skill("ok")


# ---- 5. 提示词 / 工具 ----


def test_prompt_section_has_summary_but_no_body(tmp_path):
    _make_skill(
        tmp_path / "u",
        "explain_question",
        frontmatter=(
            "name: 讲解一道题\n"
            "description: 按四段讲一道题\n"
            "when_to_use: 用户问「这题怎么做的」"
        ),
    )
    _load(tmp_path, user_root=tmp_path / "u")

    section = skills.skill_registry.prompt_section()
    assert "## 可用技能" in section
    assert "讲解一道题" in section
    assert "`explain_question`" in section
    assert "按四段讲一道题" in section
    assert "何时用：用户问「这题怎么做的」" in section
    assert "use_skill" in section
    assert BODY_MARK not in section, "正文不能进系统提示词"


def test_prompt_section_order_is_stable(tmp_path):
    """顺序稳定 = prompt 缓存前缀稳定（services/chat.py 的注释就是讲这个）。"""
    root = tmp_path / "u"
    for skill_id in ("c_skill", "a_skill", "b_skill"):
        _make_skill(root, skill_id, frontmatter=f"name: {skill_id}")
    _load(tmp_path, user_root=root)

    first = skills.skill_registry.prompt_section()
    assert first == skills.skill_registry.prompt_section()
    ids = [s.skill_id for s in skills.skill_registry.skills()]
    assert ids == sorted(ids)


def test_use_skill_tool_name_is_plain(tmp_path):
    """模型看到的工具名就是 ``use_skill``（tina 默认会加 ``skills_`` 前缀，得改回来）。"""
    _make_skill(tmp_path / "u", "x", frontmatter="name: 随便")
    _load(tmp_path, user_root=tmp_path / "u")

    bundle = skills.skill_registry.tools()
    assert bundle.tools_names == ["use_skill"]
    schema = bundle.tools_schemas[0]["function"]
    assert schema["name"] == "use_skill"
    assert schema["parameters"]["required"] == ["skill_id"]


def test_no_skills_no_tool(tmp_path):
    """一个 skill 都没有时不装 ``use_skill``（白占 schema）。"""
    _load(tmp_path, user_root=tmp_path / "none")
    assert skills.skill_registry.tools() is None


# ---- 6. 和插件注册表接线 ----


@pytest.fixture()
def isolated_roots(tmp_path, monkeypatch):
    """把「内置目录 / 用户目录」指到临时路径，避免读到仓库里的示例 skill。"""
    user_root = tmp_path / "storage-skills"
    bundled_root = tmp_path / "bundled-skills"
    monkeypatch.setattr(skills, "user_skills_root", lambda: user_root)
    monkeypatch.setattr(skills, "bundled_skills_root", lambda: bundled_root)
    return user_root, bundled_root


def test_plugin_registry_wires_skills(tmp_path, isolated_roots):
    """整条链：注册表加载 → 系统提示词有摘要 → tools() 里有 use_skill → status 能看到。"""
    from src.plugins.registry import PluginRegistry

    user_root, _bundled = isolated_roots
    _make_skill(user_root, "explain_question", frontmatter="name: 讲解一道题")

    registry = PluginRegistry()
    registry._ensure_loaded()

    section = registry.prompt_section()
    assert "## 可用技能" in section
    assert "讲解一道题" in section
    assert BODY_MARK not in section

    names = [name for bundle in registry.tools() or [] for name in bundle.tools_names]
    assert "use_skill" in names

    status = registry.status()
    assert [s["skill_id"] for s in status["skills"]] == ["explain_question"]
    assert status["skills"][0]["source"] == "user"
    assert status["skills_dir"] == str(user_root)


def test_reload_picks_up_new_and_removed_skills(tmp_path, isolated_roots):
    """热重载：删掉目录 + reload() → 摘要消失（不用重启后端）。"""
    from src.plugins.registry import PluginRegistry

    user_root, _bundled = isolated_roots
    path = _make_skill(user_root, "temp_skill", frontmatter="name: 临时技能")

    registry = PluginRegistry()
    registry._ensure_loaded()
    assert registry.status()["skills"], "skill 没加载上"

    path.unlink()
    path.parent.rmdir()
    registry.reload()

    assert registry.status()["skills"] == []
    assert "## 可用技能" not in registry.prompt_section()
