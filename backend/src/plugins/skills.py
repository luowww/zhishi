"""Agent Skill 机制：``SKILL.md`` 加载器 + 系统提示词注入 + ``use_skill`` 工具。

skill 是什么
------------
一份 ``SKILL.md`` = frontmatter（元信息）+ 正文（做法说明）。用户/教研写
「怎么讲定语从句」「怎么批改作文」，把文件丢进目录就生效，**不用碰 Python**。
它和插件的分工：

- 插件说「系统**有什么能力**」——能跑代码，能注册路由 / 工具 / 钩子；
- skill 只说「这件事**怎么做**」——纯文本，可审阅，可热插拔。

要跑代码就写插件，别把 skill 变成第二个插件系统。

三个来源（按优先级，先到先得）
------------------------------
1. ``<resource_dir>/skills/<skill_id>/SKILL.md``
   随主程序发布的示例/官方 skill（开发时是 ``backend/skills/``）。
2. ``<storage_dir>/skills/<skill_id>/SKILL.md``
   用户自己写的，**可以覆盖同名的内置 skill**（改内置行为不用改代码）。
3. ``<storage_dir>/plugins/<plugin_id>/skills/<skill_id>/SKILL.md``
   插件作者附带的，**跟着插件启停**：插件停用 → 它的 skill 根本不加载。

两级加载（省 token 的关键）
---------------------------
- **扫描时**只读文件开头到 frontmatter 结束的那一小段（:func:`_read_head`），
  拿到 ``name`` / ``description`` / ``when_to_use`` 就够拼摘要；
- **Agent 调 ``use_skill(skill_id)`` 时**才 :meth:`Skill.body` 读正文全文。

于是常驻上下文里每个 skill 只占两三行（几十 token），正文（几百到几千 token）
按需进上下文。几十个 skill 也不会把提示词预算吃穿——这正是「两级」的意义，
也是不能用 ``api.prompt_section`` 直接全量注入正文的原因（``api.py:110-114``）。

容错
----
任何一个文件坏了（缺 frontmatter、YAML 语法错、缺 ``name``、同名冲突）都只往
``errors`` 追加一条并记日志，**不影响其它 skill**；目录不存在静默返回空列表。
"""

from __future__ import annotations

import logging
import re
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Iterator, Optional, Sequence

import yaml
from tina.agent.core.tools import Tools

from ..core.config import config
from ..core.paths import resource_dir

logger = logging.getLogger(__name__)

# 主推布局：``skills/<id>/SKILL.md``（目录形态能带附件）；也认 ``skills/<id>.md``
SKILL_FILE = "SKILL.md"
SKILLS_DIRNAME = "skills"

_FENCE = "---"
# frontmatter 只读这么多：正常清单十几行，超过说明写歪了，别再往下读正文
_HEAD_MAX_LINES = 80
_HEAD_MAX_CHARS = 16 * 1024

# skill_id 同时是目录名、提示词里的标识、use_skill 的参数：
# 不能有空白/路径分隔符/反引号/冒号，否则提示词里用 `id` 包裹会被破坏
_ID_RE = re.compile(r"^[^\s/\\:`'\"]{1,64}$")

# 正文为空时给模型的一句人话（不是错误，只是这个 skill 没写正文）
_EMPTY_BODY_HINT = "（这个技能只写了摘要，没有正文）"


# ---------------------------------------------------------------- 路径


def user_skills_root() -> Path:
    """用户自己写的 skill：``<device_storage_dir>/skills``（目录不存在很正常）。

    设备级（不随 zhixu 账号切换）：skill 是「装在这台机器上的能力」。
    """
    return Path(config.device_storage_dir) / SKILLS_DIRNAME


def bundled_skills_root() -> Path:
    """随主程序发布的 skill：开发时 ``backend/skills/``，冻结后在只读资源目录里。"""
    return resource_dir() / SKILLS_DIRNAME


def plugin_skills_root(plugin_path: Path) -> Path:
    """插件自带的 skill：``<插件目录>/skills``。"""
    return Path(plugin_path) / SKILLS_DIRNAME


# ---------------------------------------------------------------- frontmatter


def _normalize(text: str) -> str:
    return (text or "").replace("\r\n", "\n").replace("\r", "\n")


def _frontmatter_span(lines: list[str]) -> Optional[tuple[int, Optional[int]]]:
    """找 frontmatter 的行区间：``(起始行, 结束行)``，结束行 ``None`` 表示没闭合。

    起始行是第一个 ``---``（前面允许空行 / BOM）；结束行是下一个 ``---`` 或 ``...``。
    完全没有 frontmatter 时返回 ``None``。
    """
    idx = 0
    while idx < len(lines) and not lines[idx].strip():
        idx += 1
    if idx >= len(lines) or lines[idx].strip().lstrip("\ufeff").strip() != _FENCE:
        return None
    for j in range(idx + 1, len(lines)):
        if lines[j].strip() in (_FENCE, "..."):
            return idx, j
    return idx, None


def parse_frontmatter(text: str) -> tuple[Optional[dict], Optional[str]]:
    """解析 ``---`` 之间的 YAML。返回 ``(数据, 错误)``，两个都不会同时有值。

    - 没有 frontmatter / 没闭合 / 不是合法 YAML / 不是 mapping → ``(None, 错误)``
    - frontmatter 是空的 → ``({}, None)``，缺哪个字段交给上层判
    """
    lines = _normalize(text).split("\n")
    span = _frontmatter_span(lines)
    if span is None:
        return None, "缺少 frontmatter（文件第一行应是 ---）"
    start, end = span
    if end is None:
        return None, "frontmatter 没有结束的 ---"
    block = "\n".join(lines[start + 1 : end])
    if not block.strip():
        return {}, None
    try:
        data = yaml.safe_load(block)
    except yaml.YAMLError as exc:
        first_line = str(exc).splitlines()[0] if str(exc) else exc.__class__.__name__
        return None, f"frontmatter 不是合法 YAML：{first_line}"
    if data is None:
        return {}, None
    if not isinstance(data, dict):
        return None, "frontmatter 必须是键值对（YAML mapping），比如 name: xxx"
    return data, None


def split_frontmatter(text: str) -> tuple[Optional[dict], str]:
    """拆成 ``(frontmatter, 正文)``；没有 frontmatter 时正文就是全文。"""
    data, _err = parse_frontmatter(text)
    lines = _normalize(text).split("\n")
    span = _frontmatter_span(lines)
    if span is None or span[1] is None:
        return data, text.strip()
    return data, "\n".join(lines[span[1] + 1 :]).strip()


def _read_head(path: Path) -> tuple[str, Optional[str]]:
    """只读 frontmatter 那一段（到第二个 ``---`` 为止），**绝不读正文**。

    正文可能有几十 KB；扫描几十个 skill 时全读进来纯属浪费——启动阶段只需要
    ``name`` / ``description`` / ``when_to_use``。所以这里逐行读到收尾的 ``---``
    就停，再加一个行数/字符数上限兜底（防止有人忘了写收尾的 ``---``）。
    """
    chunks: list[str] = []
    total = 0
    opened = False
    try:
        with path.open("r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                stripped = line.strip().lstrip("\ufeff").strip()
                chunks.append(line)
                total += len(line)
                if not opened:
                    if not stripped:
                        continue  # frontmatter 前允许空行
                    if stripped != _FENCE:
                        break  # 第一行不是 --- ：没有 frontmatter，交给解析器报错
                    opened = True
                    continue
                if stripped in (_FENCE, "..."):
                    break
                if total > _HEAD_MAX_CHARS or len(chunks) > _HEAD_MAX_LINES:
                    break
    except OSError as exc:
        return "", f"读取失败：{exc}"
    return "".join(chunks), None


def _as_text(value) -> str:
    if isinstance(value, str):
        return value.strip()
    if value is None or isinstance(value, (list, tuple, dict, set)):
        return ""
    return str(value).strip()


def _as_list(value) -> tuple[str, ...]:
    """``allowed_tools`` 既接受 YAML 列表，也接受逗号分隔的字符串。"""
    if isinstance(value, (list, tuple)):
        return tuple(s for s in (_as_text(item) for item in value) if s)
    if isinstance(value, str):
        raw = value.replace("，", ",").replace("、", ",")
        return tuple(s for s in (part.strip() for part in raw.split(",")) if s)
    return ()


# ---------------------------------------------------------------- Skill


@dataclass(frozen=True)
class Skill:
    """一个 skill 的**摘要**（不含正文——正文靠 :meth:`body` 按需读盘）。"""

    skill_id: str
    name: str
    description: str = ""
    when_to_use: str = ""
    version: str = ""
    allowed_tools: tuple[str, ...] = ()
    path: Optional[Path] = None
    source: str = "user"  # bundled / user / plugin
    plugin_id: Optional[str] = None

    @property
    def display(self) -> str:
        """给人看的名字，没写 name 时退回 skill_id。"""
        return self.name or self.skill_id

    def body(self) -> str:
        """读正文全文（去掉 frontmatter）。**这就是两级加载的第二级**：调到这里才读盘。"""
        if self.path is None:
            return ""
        try:
            text = Path(self.path).read_text(encoding="utf-8", errors="replace")
        except OSError as exc:
            logger.warning("读取 skill %s 失败：%s", self.skill_id, exc)
            return ""
        _data, body = split_frontmatter(text)
        return body

    def prompt_line(self) -> str:
        """系统提示词里的一行（常驻成本就这一两行）。"""
        desc = " ".join((self.description or "").split())
        line = f"- {self.display}（`{self.skill_id}`）"
        if desc:
            line += f"：{desc}"
        when = " ".join((self.when_to_use or "").split())
        if when:
            line += f"\n  何时用：{when}"
        return line

    def render(self) -> str:
        """``use_skill`` 的返回值：一段可直接照做的说明。"""
        body = self.body()
        head = [f"# 技能：{self.display}（{self.skill_id}）"]
        if self.description:
            head.append(self.description)
        if self.when_to_use:
            head.append(f"适用场景：{self.when_to_use}")
        if self.allowed_tools:
            head.append("建议用的工具：" + "、".join(self.allowed_tools))
        if not body:
            head.append(_EMPTY_BODY_HINT)
            return "\n".join(head)
        return "\n".join(head) + "\n\n" + body

    def summary(self) -> dict:
        size = 0
        if self.path is not None:
            try:
                size = Path(self.path).stat().st_size
            except OSError:  # pragma: no cover - 文件刚被删
                size = 0
        return {
            "skill_id": self.skill_id,
            "name": self.display,
            "description": self.description,
            "when_to_use": self.when_to_use,
            "version": self.version,
            "allowed_tools": list(self.allowed_tools),
            "source": self.source,
            "plugin_id": self.plugin_id,
            "path": str(self.path) if self.path is not None else None,
            "size": size,
        }


def load_skill_file(
    path: Path,
    *,
    skill_id: str,
    source: str = "user",
    plugin_id: Optional[str] = None,
) -> tuple[Optional[Skill], Optional[str]]:
    """解析一个 ``SKILL.md`` 的 frontmatter（**不读正文**）。返回 ``(Skill, 错误)``。"""
    if not _ID_RE.match(skill_id or ""):
        return None, (
            f"「{skill_id}」不能当 skill_id："
            "目录名/文件名别含空格、斜杠、冒号、引号，最长 64 字符"
        )
    head, err = _read_head(path)
    if err:
        return None, err
    data, err = parse_frontmatter(head)
    if err:
        return None, err
    data = data or {}
    name = _as_text(data.get("name"))
    if not name:
        return None, "frontmatter 缺少 name（展示名，比如 name: 讲解一道题）"
    return (
        Skill(
            skill_id=skill_id,
            name=name,
            description=_as_text(data.get("description")),
            when_to_use=_as_text(data.get("when_to_use")),
            version=_as_text(data.get("version")),
            allowed_tools=_as_list(data.get("allowed_tools")),
            path=Path(path),
            source=source,
            plugin_id=plugin_id,
        ),
        None,
    )


def iter_skill_files(root: Path) -> Iterator[tuple[str, Path]]:
    """产出 ``(skill_id, 文件路径)``。目录不存在就静默返回（**这不是错误**）。

    两种布局都认，``<id>/SKILL.md`` 是主推（目录形态能放附件）::

        skills/explain_question/SKILL.md
        skills/explain_question.md
    """
    root = Path(root)
    if not root.is_dir():
        return
    try:
        children = sorted(root.iterdir())
    except OSError as exc:  # pragma: no cover - 权限/盘符异常
        logger.warning("读取 skill 目录失败：%s（%s）", root, exc)
        return
    for child in children:
        if child.name.startswith("."):  # 隐藏目录/文件（.gitkeep 之类）
            continue
        if child.is_dir():
            target = child / SKILL_FILE
            if target.is_file():
                yield child.name, target
            continue
        if child.suffix.lower() != ".md":
            continue
        if child.stem.lower() in {"readme", "index"}:
            continue  # 目录说明不是 skill
        yield child.stem, child


def _load_root(
    root: Path,
    *,
    source: str,
    plugin_id: Optional[str] = None,
    errors: Optional[list[dict]] = None,
) -> list[Skill]:
    """扫一个目录，逐个解析。**单个文件坏了只记错误，不影响其它。**"""
    out: list[Skill] = []
    for skill_id, path in iter_skill_files(root):
        skill, err = load_skill_file(
            path, skill_id=skill_id, source=source, plugin_id=plugin_id
        )
        if err:
            logger.warning("skill %s 跳过：%s（%s）", skill_id, err, path)
            if errors is not None:
                errors.append(
                    {
                        "skill_id": skill_id,
                        "plugin_id": plugin_id,
                        "source": source,
                        "error": err,
                        "path": str(path),
                    }
                )
            continue
        out.append(skill)
    return out


# ---------------------------------------------------------------- 注册表


class SkillRegistry:
    """skill 的加载与查询。由 :class:`~src.plugins.registry.PluginRegistry` 驱动加载。

    进程级单例 ``skill_registry``（和 ``hooks`` 的模块级总线同一种风格）：
    ``use_skill`` 工具在模块级定义一次，读的就是这里当前的快照。
    """

    def __init__(self) -> None:
        self._skills: dict[str, Skill] = {}
        self._errors: list[dict] = []
        self._lock = threading.Lock()

    # ---- 加载 ----

    def load(
        self,
        plugin_roots: Sequence[tuple[str, Path]] | None = None,
        *,
        user_root: Optional[Path] = None,
        bundled_root: Optional[Path] = None,
    ) -> None:
        """全量重建（``reload()`` 会调它）。

        ``plugin_roots`` 是 ``(plugin_id, 插件目录)``，**只传启用中的插件**——
        插件停用 → 它的 skill 不在这个列表里 → 自然就不可见了。

        顺序 = 优先级：内置 → 用户（可覆盖内置）→ 插件（撞名让位，记一条 error）。
        排序后保存，保证每次拼出来的提示词段落完全一样（系统提示词是 prompt
        缓存的前缀，顺序一抖就全量重算）。
        """
        skills: dict[str, Skill] = {}
        errors: list[dict] = []

        for skill in _load_root(
            bundled_root if bundled_root is not None else bundled_skills_root(),
            source="bundled",
            errors=errors,
        ):
            skills[skill.skill_id] = skill

        for skill in _load_root(
            user_root if user_root is not None else user_skills_root(),
            source="user",
            errors=errors,
        ):
            self._put(skills, skill, errors, allow_override_bundled=True)

        for plugin_id, plugin_path in plugin_roots or ():
            for skill in _load_root(
                plugin_skills_root(plugin_path),
                source="plugin",
                plugin_id=plugin_id,
                errors=errors,
            ):
                self._put(skills, skill, errors, allow_override_bundled=False)

        with self._lock:
            self._skills = dict(sorted(skills.items(), key=lambda kv: kv[0]))
            self._errors = errors
        logger.info(
            "skill 已加载：%d 个（内置/用户/插件），%d 条错误",
            len(self._skills),
            len(self._errors),
        )

    @staticmethod
    def _put(
        skills: dict[str, Skill],
        skill: Skill,
        errors: list[dict],
        *,
        allow_override_bundled: bool,
    ) -> None:
        old = skills.get(skill.skill_id)
        if old is not None:
            if allow_override_bundled and old.source == "bundled":
                logger.info("skill %s 被同名用户 skill 覆盖", skill.skill_id)
            else:
                logger.warning(
                    "skill %s 重复（已有 %s 版），跳过 %s",
                    skill.skill_id,
                    old.source,
                    skill.path,
                )
                errors.append(
                    {
                        "skill_id": skill.skill_id,
                        "plugin_id": skill.plugin_id,
                        "source": skill.source,
                        "error": f"同名 skill 已存在（{old.source} 版），已跳过",
                        "path": str(skill.path) if skill.path else None,
                    }
                )
                return
        skills[skill.skill_id] = skill

    def clear(self) -> None:
        """清空（测试用；``PluginRegistry.reload()`` 也会先清）。"""
        with self._lock:
            self._skills = {}
            self._errors = []

    # ---- 查询 ----

    def skills(self) -> list[Skill]:
        """当前生效的 skill，按 skill_id 排序（顺序稳定 → 提示词缓存不失效）。"""
        return list(self._skills.values())

    def get(self, skill_id: str) -> Optional[Skill]:
        return self._skills.get(skill_id)

    def errors(self) -> list[dict]:
        return list(self._errors)

    def status(self) -> list[dict]:
        """设置页/排查用的列表（不含正文，正文用 ``GET /system/skills/{id}``）。"""
        return [skill.summary() for skill in self.skills()]

    # ---- 提示词 ----

    def prompt_section(self) -> str:
        """系统提示词里的「可用技能」段落；没有 skill 时返回空串。

        只放 name + description + when_to_use（每个两三行），**不放正文**。
        """
        items = self.skills()
        if not items:
            return ""
        lines = [
            "## 可用技能",
            "下面是用户/插件预置的**做法说明**。遇到对应场景时先调 "
            "`use_skill(skill_id)` 取全文再照做；没取到就别声称按它做了。",
        ]
        lines.extend(skill.prompt_line() for skill in items)
        return "\n".join(lines) + "\n"

    # ---- 给 Agent 用 ----

    def read(self, skill_id: str) -> str:
        """``use_skill`` 的实现：取正文全文；取不到返回一句人话（**不抛异常**）。"""
        key = (skill_id or "").strip().strip("`'\"《》“”")
        if not key:
            available = "、".join(s.skill_id for s in self.skills()) or "（当前没有技能）"
            return f"要传技能 id。当前可用：{available}"
        skill = self.get(key)
        if skill is None:
            available = "、".join(s.skill_id for s in self.skills()) or "（当前没有技能）"
            return f"没有这个技能：{key}。当前可用：{available}"
        return skill.render()

    def tools(self) -> Optional[Tools]:
        """``use_skill`` 工具包；没有 skill 时返回 None（一个都不装，省 schema）。"""
        if not self.skills():
            return None
        return build_tools()


# ---------------------------------------------------------------- 工具


def use_skill(skill_id: str) -> str:
    """取出一个技能（skill）的完整做法说明：步骤、红线、示例。

    系统提示词的「可用技能」里每个技能只给了一两行摘要；真要按照某个技能做事之前，
    先用它的 id 调一次这里，拿到完整说明。同一个技能取过一次就不用反复取。
    Args:
        skill_id: 技能 id，取自「可用技能」列表里括号中的那串（例如 explain_question）
    """
    try:
        return skill_registry.read(skill_id)
    except Exception:  # pragma: no cover - read 内部已经兜住了
        logger.warning("use_skill(%s) 失败", skill_id, exc_info=True)
        return f"取技能 {skill_id} 失败，按自己的判断回答。"


_tools_lock = threading.Lock()
_tools_cache: Optional[Tools] = None


def build_tools() -> Tools:
    """``use_skill`` 的工具包（单例；内部读的是注册表的实时快照，reload 后自动跟上）。"""
    global _tools_cache
    with _tools_lock:
        if _tools_cache is None:
            bundle = Tools(name="skills")
            bundle.register_tool(tool=use_skill)
            _rename_tool(bundle, "use_skill")
            _tools_cache = bundle
        return _tools_cache


def _rename_tool(bundle: Tools, name: str) -> None:
    """把工具在 schema 里的名字改回 ``name``。

    tina 注册工具时会把 ``Tools(name=...)`` 当命名空间前缀拼进工具名，于是
    ``use_skill`` 会变成 ``skills_use_skill``；而提示词里写的是 ``use_skill``，
    模型照着提示词调就会找不到工具。这里把 ``Tool.name`` 和 schema 里的名字一起
    改掉——tina 执行工具时按 ``Tool.name`` 反查（``Tools._get_tool_by_name``），
    改完调用链是自洽的。

    （``chat_*`` 那些工具没这么做，是因为它们的提示词和 schema 本来就对不上，
    靠模型自己猜前缀；新机制不跟这个坏习惯。）
    """
    for tool in bundle.tools:
        if tool.name == name:
            return
        if tool.original_name == name or tool.name.endswith(f"_{name}"):
            tool.name = name
            tool.schema["function"]["name"] = name
            return
    logger.warning("没找到要改名的工具：%s", name)


# ---------------------------------------------------------------- 单例

skill_registry = SkillRegistry()
