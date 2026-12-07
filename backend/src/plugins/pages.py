"""C2 声明式页面：插件用 ``api.page(name, layout)`` 声明，主程序用内置组件渲染。

设计（见 ``docs/plugin-extension-design.md`` C2 / §7.3）：

- 插件只给**数据 + 组件树**，不给 HTML/JS，所以注入不了代码，样式和原生一致
- 组件类型白名单：heading / text / card / list / button / link / grid / divider
  + ``host``（嵌宿主组件，如 Tina 对话）+ ``split``（左右两栏）
- 每个组件的属性也走白名单；长度、深度、节点数、序列化体积都有上限
- 按钮动作支持两种：
  - ``{"type": "route", "path": "/api/v1/plugins/<id>/..."}``：调插件**自己**
    已经注册的接口，不能借按钮访问别的插件的路由
  - ``{"type": "host", "component": "tina.chat", "method": "send", ...}``：
    把消息 + 上下文交给插件页面里的宿主组件（本轮 = Tina 对话）；需要
    ``host_ui`` 权限，且只有内置 / verified 外部插件可用
- 链接只允许站内绝对路径（``/quiz``）或 ``https://`` 外链，``javascript:`` / 协议
  相对地址 / ``data:`` 一律拒绝

**严格校验发生在插件注册阶段**：非法声明直接抛 ``AppError``（code
``PLUGIN_PAGE_INVALID``），不会把半成品推给前端。前端仍然按「外部输入」渲染，
遇到不认识的组件类型整块跳过（registry 只下发校验过的页面，这是第二道防线）。

这里刻意不做播放器（C2.1 ``player`` 布局）、表格、表单：它们需要专门的交互组件，
等 M1/M2 落地时再在 ``COMPONENT_TYPES`` 里加，前端同步加渲染分支。
"""

from __future__ import annotations

import json
import math
import re
from typing import Any

from ..core.errors import AppError

#: 组件类型白名单（前端 ``PluginLayoutRenderer.tsx`` 一一对应）。
COMPONENT_TYPES: frozenset[str] = frozenset(
    {
        "heading",
        "text",
        "card",
        "list",
        "button",
        "link",
        "grid",
        "divider",
        "host",
        "split",
    }
)

#: 宿主组件白名单：插件页面能嵌的主程序能力（C2 host）。
#: 只有内置插件或 trust=verified 的外部插件能用；具体校验在 registry 加载期。
HOST_COMPONENTS: dict[str, dict] = {
    "tina.chat": {
        "title": "Tina 对话",
        "methods": frozenset({"send"}),
    },
}

#: 单插件最多声明多少个页面。
MAX_PAGES_PER_PLUGIN = 20
#: 一棵组件树最多多少个节点（含根）。
MAX_NODES = 200
#: 最大嵌套深度（根是第 1 层）。
MAX_DEPTH = 6
#: 单个容器（card / grid）最多多少个子节点。
MAX_CHILDREN = 50
#: 一个页面序列化后最多多少字节。
MAX_PAGE_BYTES = 128 * 1024
#: 每页最多几个 host 节点（一页多个 host 只有单个 chatRef，且会建多个聊天会话）。
MAX_HOST_NODES_PER_PAGE = 1

MAX_HEADING_TEXT = 300
MAX_BODY_TEXT = 4000
MAX_CARD_TITLE = 200
MAX_CARD_TEXT = 2000
MAX_LIST_ITEMS = 50
MAX_LIST_ITEM_TEXT = 500
MAX_BUTTON_LABEL = 60
MAX_LINK_LABEL = 60
MAX_HREF = 2000
MAX_ROUTE_PATH = 500
MAX_PAGE_TITLE = 80

#: split 左栏占比范围（0.2 = 20%，0.8 = 80%）。
SPLIT_RATIO_MIN = 0.2
SPLIT_RATIO_MAX = 0.8

#: 宿主组件 props 上限。
MAX_HOST_TITLE = 80
MAX_HOST_PLACEHOLDER = 200
MAX_HOST_INITIAL_MESSAGE = 2000
MAX_HOST_CONTEXT_KEYS = 10
MAX_HOST_CONTEXT_STR = 200
MAX_HOST_ACTION_TEXT = 2000
#: 页面内 host 动作的上下文（一次发送随带的 context）。
MAX_HOST_ACTION_CONTEXT_KEYS = 10
MAX_HOST_ACTION_CONTEXT_STR = 200

PAGE_NAME_RE = re.compile(r"^[a-z][a-z0-9_-]{0,63}$")
ICON_RE = re.compile(r"^[a-z0-9-]{1,40}$")
#: 插件路由 path 部分：只允许 URL 安全字符，禁止 ``..``（在函数里单独判）
_ROUTE_REST_RE = re.compile(r"^[A-Za-z0-9/_.-]*$")
_ALLOWED_METHODS = frozenset({"GET", "POST"})
#: host/scalar 上下文的键名：小写字母开头，允许数字/下划线，最长 32。
CONTEXT_KEY_RE = re.compile(r"^[a-z][a-z0-9_]{0,31}$")
#: 这些键名会被前端当对象属性展开，跨语言时容易踩原型链/特殊语义，直接拒收。
FORBIDDEN_CONTEXT_KEYS = frozenset({"constructor", "prototype", "__proto__"})

#: 双向控制符 / 零宽字符 / 行分隔符：会造成视觉欺骗（RLO 反转文案）或 prompt 换行注入。
_FORBIDDEN_FORMAT_CHARS = frozenset(
    {
        0x200B,  # ZERO WIDTH SPACE
        0x200C,  # ZERO WIDTH NON-JOINER
        0x200D,  # ZERO WIDTH JOINER
        0x200E,  # LEFT-TO-RIGHT MARK
        0x200F,  # RIGHT-TO-LEFT MARK
        0x2028,  # LINE SEPARATOR
        0x2029,  # PARAGRAPH SEPARATOR
        0x202A,  # LRE
        0x202B,  # RLE
        0x202C,  # PDF
        0x202D,  # LRO
        0x202E,  # RLO
        0x2066,  # LRI
        0x2067,  # RLI
        0x2068,  # FSI
        0x2069,  # PDI
        0xFEFF,  # BOM / ZERO WIDTH NO-BREAK SPACE
    }
)

_ALLOWED_ROUTE_ACTION_KEYS = frozenset({"type", "path", "method"})
_ALLOWED_HOST_ACTION_KEYS = frozenset({"type", "component", "method", "args"})
_ALLOWED_HOST_ARGS_KEYS = frozenset({"text", "context"})
_ALLOWED_HOST_PROPS_KEYS = frozenset(
    {"compact", "title", "placeholder", "initialMessage", "context"}
)

#: 每种组件允许出现的属性（``type`` 必须存在）。
_ALLOWED_KEYS: dict[str, frozenset[str]] = {
    "heading": frozenset({"type", "text", "level"}),
    "text": frozenset({"type", "text"}),
    "card": frozenset({"type", "title", "text", "children"}),
    "list": frozenset({"type", "items", "ordered"}),
    "button": frozenset({"type", "label", "action"}),
    "link": frozenset({"type", "label", "href"}),
    "grid": frozenset({"type", "columns", "children"}),
    "divider": frozenset({"type"}),
    "host": frozenset({"type", "component", "props"}),
    "split": frozenset({"type", "left", "right", "ratio"}),
}


def _fail(path: str, message: str) -> None:
    raise AppError(
        f"插件页面声明非法（{path}）：{message}",
        status_code=400,
        code="PLUGIN_PAGE_INVALID",
    )


def _reject_forbidden_chars(
    text: str, path: str, *, allow_newline: bool, fail=None
) -> None:
    """拒绝控制字符、双向控制符、孤立代理项。

    - ``allow_newline=False``（标题/按钮文案/上下文等）：``\\n`` ``\\r`` ``\\t`` 一律拒绝
      （换行是 prompt 注入的排版手段，元数据必须单行）
    - ``allow_newline=True``（正文段落）：保留 ``\\n``/``\\t``，其它 C0/C1 控制符照拒
    - 任何位置都拒绝 U+2028/U+2029、bidi 控制符、零宽字符、孤立代理项
    - ``fail``：错误抛出回调（默认页面校验的 ``_fail``；``plugin_context`` 传自己的，
      保证错误码是 ``PLUGIN_CONTEXT_INVALID``）
    """
    _raise = fail or _fail
    for ch in text:
        code = ord(ch)
        if 0xD800 <= code <= 0xDFFF:
            _raise(path, "包含非法 Unicode 代理项")
        if code == 0x7F or 0x80 <= code <= 0x9F:
            _raise(path, "包含非法控制字符")
        if code in _FORBIDDEN_FORMAT_CHARS:
            _raise(path, "包含双向/不可见格式控制字符")
        if code < 0x20 and not (allow_newline and ch in "\n\t"):
            _raise(path, "不能包含换行或控制字符")


def _clean_text(
    value: Any,
    path: str,
    max_len: int,
    *,
    required: bool = True,
    allow_newline: bool = False,
) -> str:
    if value is None:
        if required:
            _fail(path, "不能为空")
        return ""
    if not isinstance(value, str):
        _fail(path, "必须是字符串")
    text = value.strip()
    if not text and required:
        _fail(path, "不能为空")
    if len(text) > max_len:
        _fail(path, f"超过 {max_len} 字符上限（当前 {len(text)}）")
    _reject_forbidden_chars(text, path, allow_newline=allow_newline)
    return text


def reject_unsafe_text(
    text: str,
    path: str,
    *,
    allow_newline: bool = False,
    fail=None,
) -> None:
    """公开的文本安全校验：控制字符 / bidi / 孤立代理项（extensions.py 复用）。

    ``fail`` 传别模块的错误抛出函数，保证错误码是那个模块自己的。
    """
    _reject_forbidden_chars(text, path, allow_newline=allow_newline, fail=fail)


def validate_href(value: Any, path: str) -> str:
    """链接地址：站内绝对路径（``/...``）或 ``https://`` 外链。

    不允许 ``javascript:`` / ``data:`` / ``http:`` / 协议相对 ``//host`` /
    普通相对路径 / 反斜杠 / 空白——插件是外部输入，链接必须能一眼看出会跳到哪。

    **反斜杠**：WHATWG URL 把 ``/\\evil.com`` 解析成 ``https://evil.com/``（跨域），
    所以即便看起来以 ``/`` 开头也必须拒绝（P2-3）。
    """
    href = _clean_text(value, path, MAX_HREF)
    if "\\" in href:
        _fail(path, "不能包含反斜杠")
    if any(ch.isspace() for ch in href):
        _fail(path, "不能包含空白字符")
    if href.startswith("//"):
        _fail(path, "不允许协议相对地址（//host）")
    if href.startswith("/"):
        return href
    if href.startswith("https://"):
        return href
    _fail(path, "只允许站内绝对路径（/...）或 https:// 外链")


def validate_flat_context(
    value: Any,
    path: str,
    *,
    max_keys: int,
    max_str: int,
    fail=None,
) -> dict[str, Any]:
    """扁平标量对象（页面的 host props / 扩展槽 context / chat plugin_context 共用）。

    只允许一层：值必须是字符串 / 数字 / 布尔。禁止嵌套对象和数组——上下文会被
    拼进模型提示词，结构越简单越好审查；插件真要传结构化数据就自己序列化成 JSON
    字符串（仍然受长度上限约束）。

    ``fail``：错误抛出函数（默认是页面校验的 ``_fail``；host_ui 传自己的，
    这样错误 code 是 ``PLUGIN_CONTEXT_INVALID`` 而不是 ``PLUGIN_PAGE_INVALID``）。
    """
    _raise = fail or _fail
    if value is None:
        return {}
    if not isinstance(value, dict):
        _raise(path, "必须是键值对象（值只支持字符串/数字/布尔）")
    if len(value) > max_keys:
        _raise(path, f"最多 {max_keys} 个键（当前 {len(value)}）")
    cleaned: dict[str, Any] = {}
    for key, raw in value.items():
        if not isinstance(key, str) or not CONTEXT_KEY_RE.match(key):
            _raise(path, f"键名不合法：{key!r}（小写字母开头，只含小写字母/数字/下划线，最长 32）")
        if key in FORBIDDEN_CONTEXT_KEYS:
            _raise(path, f"键名 {key!r} 保留，不允许作为上下文键")
        if isinstance(raw, bool):
            cleaned[key] = raw
        elif isinstance(raw, (int, float)):
            if isinstance(raw, float) and not math.isfinite(raw):
                _raise(f"{path}.{key}", "数字必须是有限值")
            cleaned[key] = raw
        elif isinstance(raw, str):
            text = raw.strip()
            if len(text) > max_str:
                _raise(f"{path}.{key}", f"超过 {max_str} 字符上限（当前 {len(text)}）")
            # 上下文字符串必须是单行：换行/双向控制符都能用来伪造 system prompt 小节
            _reject_forbidden_chars(
                text, f"{path}.{key}", allow_newline=False, fail=_raise
            )
            cleaned[key] = text
        else:
            _raise(f"{path}.{key}", "只支持字符串/数字/布尔")
    return cleaned


# ---- 宿主组件 ----

def _validate_host_props(component: str, value: Any, path: str) -> dict:
    if value is None:
        return {}
    if not isinstance(value, dict):
        _fail(path, "必须是对象")
    unknown = set(value) - _ALLOWED_HOST_PROPS_KEYS
    if unknown:
        _fail(
            path,
            f"宿主组件 {component} 不支持属性 {sorted(unknown)}"
            f"（允许：{sorted(_ALLOWED_HOST_PROPS_KEYS)}）",
        )
    props: dict[str, Any] = {}
    if "compact" in value:
        if not isinstance(value["compact"], bool):
            _fail(path + ".compact", "必须是布尔值")
        props["compact"] = value["compact"]
    for key, max_len in (
        ("title", MAX_HOST_TITLE),
        ("placeholder", MAX_HOST_PLACEHOLDER),
        ("initialMessage", MAX_HOST_INITIAL_MESSAGE),
    ):
        if key in value:
            text = _clean_text(value[key], f"{path}.{key}", max_len, required=False)
            if text:
                props[key] = text
    if "context" in value:
        props["context"] = validate_flat_context(
            value["context"],
            path + ".context",
            max_keys=MAX_HOST_CONTEXT_KEYS,
            max_str=MAX_HOST_CONTEXT_STR,
        )
    return props


def _validate_host_action(value: dict, path: str) -> dict:
    unknown = set(value) - _ALLOWED_HOST_ACTION_KEYS
    if unknown:
        _fail(path, f"host 动作不支持属性 {sorted(unknown)}（允许：{sorted(_ALLOWED_HOST_ACTION_KEYS)}）")

    component = value.get("component")
    if not isinstance(component, str) or component not in HOST_COMPONENTS:
        _fail(
            path + ".component",
            f"未知宿主组件 {component!r}（允许：{', '.join(sorted(HOST_COMPONENTS))}）",
        )
    methods = HOST_COMPONENTS[component]["methods"]
    method = value.get("method")
    if not isinstance(method, str) or method not in methods:
        _fail(path + ".method", f"宿主组件 {component} 只支持动作 {sorted(methods)}")

    args = value.get("args")
    if not isinstance(args, dict):
        _fail(path + ".args", "必须是对象")
    unknown_args = set(args) - _ALLOWED_HOST_ARGS_KEYS
    if unknown_args:
        _fail(
            path + ".args",
            f"host 动作参数不支持 {sorted(unknown_args)}（允许：{sorted(_ALLOWED_HOST_ARGS_KEYS)}）",
        )
    cleaned_args: dict[str, Any] = {
        "text": _clean_text(args.get("text"), path + ".args.text", MAX_HOST_ACTION_TEXT),
    }
    if "context" in args:
        cleaned_args["context"] = validate_flat_context(
            args["context"],
            path + ".args.context",
            max_keys=MAX_HOST_ACTION_CONTEXT_KEYS,
            max_str=MAX_HOST_ACTION_CONTEXT_STR,
        )
    return {"type": "host", "component": component, "method": method, "args": cleaned_args}


def _validate_route_action(plugin_id: str, value: dict, path: str) -> dict:
    unknown = set(value) - _ALLOWED_ROUTE_ACTION_KEYS
    if unknown:
        _fail(path, f"route 动作不支持属性 {sorted(unknown)}（允许：{sorted(_ALLOWED_ROUTE_ACTION_KEYS)}）")
    raw_path = _clean_text(value.get("path"), path + ".path", MAX_ROUTE_PATH)
    prefix = f"/api/v1/plugins/{plugin_id}/"
    if not raw_path.startswith(prefix):
        _fail(path + ".path", f"必须指向本插件接口，即以 {prefix} 开头")
    rest = raw_path[len(prefix) :]
    if not _ROUTE_REST_RE.match(rest) or ".." in rest:
        _fail(path + ".path", "只能包含字母、数字、/ _ . -，且不能有 ..")
    method = value.get("method")
    if method is None:
        method = "GET"
    if not isinstance(method, str) or method.upper() not in _ALLOWED_METHODS:
        _fail(path + ".method", "只支持 GET / POST")
    return {"type": "route", "path": raw_path, "method": method.upper()}


def _validate_action(plugin_id: str, value: Any, path: str) -> dict:
    if not isinstance(value, dict):
        _fail(path, "必须是对象 {type, ...}")
    action_type = value.get("type")
    if action_type == "route":
        return _validate_route_action(plugin_id, value, path)
    if action_type == "host":
        return _validate_host_action(value, path)
    _fail(path + ".type", f"未知动作类型 {action_type!r}（支持 route / host）")


def _validate_children(
    plugin_id: str,
    value: Any,
    path: str,
    depth: int,
    counter: list[int],
) -> list[dict]:
    if not isinstance(value, list):
        _fail(path, "children 必须是数组")
    if len(value) > MAX_CHILDREN:
        _fail(path, f"子节点最多 {MAX_CHILDREN} 个（当前 {len(value)}）")
    return [
        _validate_node(plugin_id, item, f"{path}[{i}]", depth + 1, counter)
        for i, item in enumerate(value)
    ]


def _validate_node(
    plugin_id: str,
    node: Any,
    path: str,
    depth: int,
    counter: list[int],
) -> dict:
    if depth > MAX_DEPTH:
        _fail(path, f"嵌套超过 {MAX_DEPTH} 层")
    if not isinstance(node, dict):
        _fail(path, "组件必须是对象")
    counter[0] += 1
    if counter[0] > MAX_NODES:
        _fail(path, f"组件节点总数超过 {MAX_NODES}")

    node_type = node.get("type")
    if not isinstance(node_type, str) or node_type not in COMPONENT_TYPES:
        _fail(path + ".type", f"未知组件类型 {node_type!r}（允许：{', '.join(sorted(COMPONENT_TYPES))}）")

    allowed = _ALLOWED_KEYS[node_type]
    unknown = set(node) - allowed
    if unknown:
        _fail(path, f"组件 {node_type} 不支持属性 {sorted(unknown)}（允许：{sorted(allowed)}）")

    cleaned: dict[str, Any] = {"type": node_type}

    if node_type == "heading":
        cleaned["text"] = _clean_text(node.get("text"), path + ".text", MAX_HEADING_TEXT)
        level = node.get("level", 2)
        if level not in (2, 3):
            _fail(path + ".level", "只支持 2 / 3")
        cleaned["level"] = level

    elif node_type == "text":
        cleaned["text"] = _clean_text(
            node.get("text"), path + ".text", MAX_BODY_TEXT, allow_newline=True
        )

    elif node_type == "card":
        title = _clean_text(node.get("title"), path + ".title", MAX_CARD_TITLE, required=False)
        text = _clean_text(
            node.get("text"), path + ".text", MAX_CARD_TEXT, required=False, allow_newline=True
        )
        children = (
            _validate_children(plugin_id, node.get("children"), path + ".children", depth, counter)
            if node.get("children") is not None
            else []
        )
        if not title and not text and not children:
            _fail(path, "卡片至少要有 title / text / children 之一")
        if title:
            cleaned["title"] = title
        if text:
            cleaned["text"] = text
        if children:
            cleaned["children"] = children

    elif node_type == "list":
        items = node.get("items")
        if not isinstance(items, list) or not items:
            _fail(path + ".items", "必须是非空字符串数组")
        if len(items) > MAX_LIST_ITEMS:
            _fail(path + ".items", f"最多 {MAX_LIST_ITEMS} 项（当前 {len(items)}）")
        cleaned["items"] = [
            _clean_text(item, f"{path}.items[{i}]", MAX_LIST_ITEM_TEXT)
            for i, item in enumerate(items)
        ]
        ordered = node.get("ordered", False)
        if not isinstance(ordered, bool):
            _fail(path + ".ordered", "必须是布尔值")
        if ordered:
            cleaned["ordered"] = True

    elif node_type == "button":
        cleaned["label"] = _clean_text(node.get("label"), path + ".label", MAX_BUTTON_LABEL)
        cleaned["action"] = _validate_action(plugin_id, node.get("action"), path + ".action")

    elif node_type == "link":
        cleaned["label"] = _clean_text(node.get("label"), path + ".label", MAX_LINK_LABEL)
        cleaned["href"] = validate_href(node.get("href"), path + ".href")

    elif node_type == "grid":
        columns = node.get("columns", 1)
        if not isinstance(columns, int) or isinstance(columns, bool) or not 1 <= columns <= 4:
            _fail(path + ".columns", "只支持 1~4 的整数")
        children = _validate_children(
            plugin_id, node.get("children"), path + ".children", depth, counter
        )
        if not children:
            _fail(path + ".children", "grid 至少要有一个子节点")
        cleaned["columns"] = columns
        cleaned["children"] = children

    elif node_type == "host":
        component = node.get("component")
        if not isinstance(component, str) or component not in HOST_COMPONENTS:
            _fail(
                path + ".component",
                f"未知宿主组件 {component!r}（允许：{', '.join(sorted(HOST_COMPONENTS))}）",
            )
        cleaned["component"] = component
        props = _validate_host_props(component, node.get("props"), path + ".props")
        if props:
            cleaned["props"] = props

    elif node_type == "split":
        for side in ("left", "right"):
            if node.get(side) is None:
                _fail(path, f"split 缺少 {side} 栏")
            cleaned[side] = _validate_node(
                plugin_id, node[side], f"{path}.{side}", depth + 1, counter
            )
        ratio = node.get("ratio", 0.5)
        if (
            not isinstance(ratio, (int, float))
            or isinstance(ratio, bool)
            or not SPLIT_RATIO_MIN <= float(ratio) <= SPLIT_RATIO_MAX
        ):
            _fail(path + ".ratio", f"左栏占比只支持 {SPLIT_RATIO_MIN}~{SPLIT_RATIO_MAX}")
        cleaned["ratio"] = float(ratio)

    # divider 只有 type，上面已经处理完
    return cleaned


def _node_uses_host(node: Any) -> bool:
    if not isinstance(node, dict):
        return False
    node_type = node.get("type")
    if node_type == "host":
        return True
    if node_type == "button":
        action = node.get("action")
        return isinstance(action, dict) and action.get("type") == "host"
    if node_type == "split":
        return _node_uses_host(node.get("left")) or _node_uses_host(node.get("right"))
    children = node.get("children")
    if isinstance(children, list):
        return any(_node_uses_host(child) for child in children)
    return False


def layout_uses_host(layout: Any) -> bool:
    """组件树里是否用了宿主组件（host 节点或 button 的 host 动作）。

    ``registry`` 用它做两件事：注册时要求 ``host_ui`` 权限；外部插件加载后
    按 trust 级别决定保留还是降级。
    """
    if isinstance(layout, list):
        return any(_node_uses_host(node) for node in layout)
    return _node_uses_host(layout)


def count_host_nodes(layout: Any) -> int:
    """组件树里的 host 节点数量（不含 button 的 host 动作）。

    前端一个页面只维护一个 host 句柄（一个 Tina 面板），一页多个 host 会互相串台、
    还会创建多个聊天会话；注册阶段直接限制 ``MAX_HOST_NODES_PER_PAGE``。
    """
    if isinstance(layout, list):
        return sum(count_host_nodes(node) for node in layout)
    if not isinstance(layout, dict):
        return 0
    total = 1 if layout.get("type") == "host" else 0
    for side in ("left", "right"):
        total += count_host_nodes(layout.get(side))
    children = layout.get("children")
    if isinstance(children, list):
        total += sum(count_host_nodes(child) for child in children)
    return total


def build_page(
    plugin_id: str,
    name: Any,
    layout: Any,
    *,
    title: Any = None,
    icon: Any = None,
) -> dict:
    """校验并序列化一个页面声明；非法时抛 ``AppError(PLUGIN_PAGE_INVALID)``。"""
    if not isinstance(name, str) or not PAGE_NAME_RE.match(name):
        _fail("name", "页面名必须是小写字母开头的 [a-z0-9_-]，最长 64")

    if layout is None:
        _fail("layout", "缺少组件树")
    counter = [0]
    if isinstance(layout, list):
        if not layout:
            _fail("layout", "组件数组不能为空")
        cleaned_layout: Any = [
            _validate_node(plugin_id, item, f"layout[{i}]", 1, counter)
            for i, item in enumerate(layout)
        ]
    elif isinstance(layout, dict):
        cleaned_layout = _validate_node(plugin_id, layout, "layout", 1, counter)
    else:
        _fail("layout", "必须是组件对象或组件数组")

    page_title = title
    if page_title is None:
        page_title = name
    page_title = _clean_text(page_title, "title", MAX_PAGE_TITLE)

    host_count = count_host_nodes(cleaned_layout)
    if host_count > MAX_HOST_NODES_PER_PAGE:
        _fail(
            "layout",
            f"每页最多 {MAX_HOST_NODES_PER_PAGE} 个 host 组件（当前 {host_count}）；"
            "需要多个对话请拆成多个页面",
        )

    clean_icon: str | None = None
    if icon is not None:
        if not isinstance(icon, str) or not ICON_RE.match(icon):
            _fail("icon", "必须是小写字母/数字/连字符，最长 40")
        clean_icon = icon

    payload = {"name": name, "title": page_title, "icon": clean_icon, "layout": cleaned_layout}
    text = json.dumps(payload, ensure_ascii=False)
    if len(text.encode("utf-8")) > MAX_PAGE_BYTES:
        _fail("layout", f"页面序列化后超过 {MAX_PAGE_BYTES} 字节上限")
    return payload
