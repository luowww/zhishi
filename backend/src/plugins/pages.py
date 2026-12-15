"""C2 声明式页面：插件用 ``api.page(name, layout)`` 声明，主程序用内置组件渲染。

设计（见 ``docs/plugins/plugin-development.md`` C2 / §7.3）：

- 插件只给**数据 + 组件树**，不给 HTML/JS，所以注入不了代码，样式和原生一致
- 组件类型白名单：heading / text / card / list / button / link / grid / divider
  + ``stat``（动态统计卡）+ ``host``（嵌宿主组件，如 Tina 对话）+ ``split``（左右两栏）
  + ``c6``（插件自带前端包，sandbox iframe；见 ``plugins/c6.py``）
  + ``player``（M1 最小听力播放器：src + 可选字幕 cue，见下方说明）
- 每个组件的属性也走白名单；长度、深度、节点数、序列化体积都有上限
- ``list`` / ``stat`` 支持**动态数据绑定**（C2 v2）：用 ``source`` 声明要拉取
  本插件自己的一个只读接口，前端按 ``items_path`` / ``value_path`` 取字段渲染。
  数据源只能指向**本插件的相对路径**（``/words``），方法只允许 GET，字段路径只
  允许点分简单 key（``a.b.c``，不允许数组下标）；接口是否存在由 registry 在
  插件注册完成后校验，找不到只降级该页面、不拖垮整个插件。
- 按钮动作支持两种：
  - ``{"type": "route", "path": "/api/v1/plugins/<id>/..."}``：调插件**自己**
    已经注册的接口，不能借按钮访问别的插件的路由
  - ``{"type": "host", "component": "tina.chat", "method": "send", ...}``：
    把消息 + 上下文交给插件页面里的宿主组件（本轮 = Tina 对话）；需要
    ``host_ui`` 权限，且只有内置 / verified 外部插件可用
- 链接只允许站内绝对路径（``/quiz``）或 ``https://`` 外链，``javascript:`` / 协议
  相对地址 / ``data:`` 一律拒绝
- ``form`` 组件（C2 表单，v1）让插件页面能真正**写**：声明字段（text / number /
  textarea / select / checkbox）和一个提交动作 ``submit``（只允许 POST 到本插件
  已注册的接口）。前端同源 JSON POST，成功/失败都显示在表单内；提交体只有
  ``{字段名: 值}``，字段名/类型/长度全部白名单。**不新增权限**：页面仍走
  ``ui_page`` 信任门，写接口仍然是插件自己的路由（主程序鉴权）。

**严格校验发生在插件注册阶段**：非法声明直接抛 ``AppError``（code
``PLUGIN_PAGE_INVALID``），不会把半成品推给前端。前端仍然按「外部输入」渲染，
遇到不认识的组件类型整块跳过（registry 只下发校验过的页面，这是第二道防线）。

这里刻意不做完整 C2.1 ``player`` 布局（多音轨/字幕轨/录音/断点续播）：M1 只加了
一个**最小播放组件节点** ``{type:"player", src, title?, cues?}``，前端 ``Player``
负责播放/倍速/逐句跳/AB 循环；多音轨等更复杂的语义留给后续版本在
``COMPONENT_TYPES`` 里加类型、前端同步加渲染分支。
"""

from __future__ import annotations

import json
import math
import re
from typing import Any, Optional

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
        "stat",
        "host",
        "split",
        "c6",
        # C2 表单（v1）：一个 form 节点声明字段 + POST 提交动作
        "form",
        # M1 最小听力播放器：src（音频地址）+ 可选字幕 cue
        "player",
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
#: 每页最多几个**动态数据组件**（带 source 的 list / stat）。
#: 一个页面开太多请求会放大后端压力，也不好排障；需要更多内容请拆成多个页面。
MAX_DYNAMIC_NODES_PER_PAGE = 3
#: 每页最多几个 C6 组件（sandbox iframe）。一页多个 iframe 会建多个文档、
#: 高度/握手互相干扰，v1 明确只允许 1 个。
MAX_C6_NODES_PER_PAGE = 1
#: 单页最多几个表单（C2 form）。一个表单就是一组写操作，太多会让人不知道提交哪个；
#: 需要更多请拆页面。
MAX_FORMS_PER_PAGE = 2
#: 每页最多几个 player 组件（M1 听力播放器）。一段听力一个播放器；
#: 有多个音频段时建议在插件侧合成一个播放列表或拆成多个页面。
MAX_PLAYER_NODES_PER_PAGE = 2
#: player 展示名上限 / 字幕 cue 条数上限 / 单条 cue 文本上限。
MAX_PLAYER_TITLE = 100
MAX_PLAYER_CUES = 200
MAX_PLAYER_CUE_TEXT = 300
#: 单条 cue 的时间上限（秒）= 24 小时：防止脏数字把前端进度条撑爆。
MAX_PLAYER_SECONDS = 24 * 60 * 60
#: 单个表单最多几个字段（提交体只有 ≤10 个键，宿主中间件也按同一上限校验请求体）。
MAX_FORM_FIELDS = 10
#: 表单标题 / 字段 label / placeholder / 提交按钮文案 / 成功文案上限。
MAX_FORM_TITLE = 200
MAX_FIELD_LABEL = 60
MAX_FIELD_PLACEHOLDER = 200
MAX_SUBMIT_LABEL = 60
MAX_SUBMIT_SUCCESS_TEXT = 200
#: 文本/多行文本字段的 maxLength 上限（默认值见 ``FORM_FIELD_DEFAULT_MAX_LENGTH``）。
MAX_FIELD_MAX_LENGTH = 2000
#: 单个表单字段值的字符上限（= ``MAX_FIELD_MAX_LENGTH``；后端中间件强制）。
MAX_FORM_VALUE_CHARS = 2000
#: 下拉框选项上限 / 单个选项文本上限。
MAX_SELECT_OPTIONS = 20
MAX_SELECT_OPTION_TEXT = 64
#: 一次表单提交的 JSON 请求体上限（64KB）：必须自洽覆盖「10 字段 × 2000 字符」
#: 的合法组合（10 × 2000 个 ASCII ≈ 20KB + JSON 开销；UTF-8 中文最多 ~60KB）。
#: 宿主中间件对带 ``X-Zhishi-Plugin-Form`` 头的 POST 强制这个上限（超限 413）。
MAX_FORM_BODY_BYTES = 64 * 1024
#: 前端提交 C2 表单时带的请求头：宿主据此识别「这是表单提交」并强制 JSON/体积/
#: 扁平标量/字段白名单；普通插件 POST（如 english 的上传）不带该头，行为不变。
FORM_REQUEST_HEADER = "X-Zhishi-Plugin-Form"
FORM_REQUEST_HEADER_VALUE = "1"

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
#: 动态数据源 route 的上限（相对本插件，不含插件前缀）。
MAX_SOURCE_ROUTE = 500
#: 动态列表 empty 文案 / stat label 上限。
MAX_DYNAMIC_EMPTY = 200
MAX_DYNAMIC_LABEL = 60
#: 字段路径（items_path / value_path / total_path / item 映射）上限。
MAX_SOURCE_FIELD_PATH = 200
#: 动态数据源 query 参数：最多几个、key/value 字符集与长度。
MAX_SOURCE_PARAMS = 5
MAX_SOURCE_PARAM_LEN = 64
#: 组件树 walker 的防御式最大深度：注册期校验过的页面 ≤ MAX_DEPTH，
#: 但读路径可能遇到插件直接改写 ``api.pages`` 塞进来的畸形/超深树，
#: 必须在这里止损，不能 RecursionError 把 /plugins-ui/pages 和设置页打成 500。
MAX_LAYOUT_WALK_DEPTH = 12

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
#: 动态数据源的 route：**插件自己的相对路径**（以 / 开头、URL 安全字符）。
#: 不含 ``://`` / ``?`` / ``#`` / 反斜杠 / 空白 / ``..``（在函数里逐条判并给可读错误）。
SOURCE_ROUTE_RE = re.compile(r"^/[A-Za-z0-9/_.-]*$")
#: 动态字段路径：只允许点分简单 key（``words`` / ``data.items``），
#: 不允许数组下标（``words[0]``）、通配、空格或其它特殊字符。
SOURCE_FIELD_PATH_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$")
#: 动态 query 参数的 key / value：只允许字母、数字、``_``、``-``、``.``。
SOURCE_PARAM_RE = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")
_ALLOWED_METHODS = frozenset({"GET", "POST"})
#: host/scalar 上下文的键名：小写字母开头，允许数字/下划线，最长 32。
CONTEXT_KEY_RE = re.compile(r"^[a-z][a-z0-9_]{0,31}$")
#: 这些键名会被前端当对象属性展开，跨语言时容易踩原型链/特殊语义，直接拒收。
FORBIDDEN_CONTEXT_KEYS = frozenset({"constructor", "prototype", "__proto__"})
#: 表单字段名：小写字母开头，只含小写字母/数字/下划线，最长 32。
#: 与 ``CONTEXT_KEY_RE`` 同一套字符集（提交体就是扁平 JSON 对象）。
FORM_FIELD_NAME_RE = re.compile(r"^[a-z][a-z0-9_]{0,31}$")
#: 表单字段类型白名单：text / number 对应 HTML ``<input>``，
#: textarea / select / checkbox 与 HTML 元素同名。
FORM_FIELD_TYPES: frozenset[str] = frozenset(
    {"text", "number", "textarea", "select", "checkbox"}
)
#: 文本类字段省略 ``maxLength`` 时的默认值（前端输入框也会带上这个上限）。
FORM_FIELD_DEFAULT_MAX_LENGTH: dict[str, int] = {"text": 200, "textarea": 1000}

#: 双向控制符 / 零宽字符 / 行分隔符：会造成视觉欺骗（RLO 反转文案）或 prompt 换行注入。
#: 除经典 bidi 控制符外，补齐 ALM（U+061C）、WORD JOINER / 不可见运算符（U+2060-U+2064）、
#: 软连字符（U+00AD）、蒙古文元音分隔符（U+180E）与 interlinear annotation（U+FFF9-U+FFFB）。
_FORBIDDEN_FORMAT_CHARS = frozenset(
    {
        0x00AD,  # SOFT HYPHEN
        0x061C,  # ARABIC LETTER MARK
        0x180E,  # MONGOLIAN VOWEL SEPARATOR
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
        0x2060,  # WORD JOINER
        0x2061,  # FUNCTION APPLICATION
        0x2062,  # INVISIBLE TIMES
        0x2063,  # INVISIBLE SEPARATOR
        0x2064,  # INVISIBLE PLUS
        0x2066,  # LRI
        0x2067,  # RLI
        0x2068,  # FSI
        0x2069,  # PDI
        0xFEFF,  # BOM / ZERO WIDTH NO-BREAK SPACE
        0xFFF9,  # INTERLINEAR ANNOTATION ANCHOR
        0xFFFA,  # INTERLINEAR ANNOTATION SEPARATOR
        0xFFFB,  # INTERLINEAR ANNOTATION TERMINATOR
    }
)

_ALLOWED_ROUTE_ACTION_KEYS = frozenset({"type", "path", "method"})
_ALLOWED_HOST_ACTION_KEYS = frozenset({"type", "component", "method", "args"})
_ALLOWED_HOST_ARGS_KEYS = frozenset({"text", "context"})
_ALLOWED_HOST_PROPS_KEYS = frozenset(
    {"compact", "title", "placeholder", "initialMessage", "context"}
)

#: 动态数据源 ``source`` 的允许字段（list / stat 各自一套）。
#: stat 的 ``value_path`` 在组件节点上（与 source 平级），不在 source 里。
#: v1 用 ``params`` + ``total_path`` 如实呈现「共 N 条、显示前 M 条」，
#: **不支持 cursor 分页**（cursor_path 已移除：校验了却不消费会误导插件作者）。
_ALLOWED_LIST_SOURCE_KEYS = frozenset(
    {"route", "method", "items_path", "params", "total_path"}
)
_ALLOWED_STAT_SOURCE_KEYS = frozenset({"route", "method", "params"})
#: 动态列表额外允许的属性（与静态 list 的 items/ordered 互斥）。
_ALLOWED_DYNAMIC_LIST_KEYS = frozenset({"type", "source", "empty", "item"})
#: item 映射只允许这三个人类可读的槽位，值是被渲染记录的字段名。
_ALLOWED_ITEM_KEYS = frozenset({"title", "subtitle", "badge", "dict", "audio"})

#: player 字幕 cue 的允许字段：start / end（秒，必填）+ text（可选）。
_ALLOWED_PLAYER_CUE_KEYS = frozenset({"start", "end", "text"})

#: 表单节点 / 提交动作 / 字段类型各自的属性白名单。
_ALLOWED_FORM_KEYS = frozenset({"type", "title", "fields", "submit"})
_ALLOWED_FORM_SUBMIT_KEYS = frozenset(
    {"label", "route", "method", "success_text", "reset"}
)
_FORM_FIELD_COMMON_KEYS = frozenset(
    {"name", "label", "type", "required", "placeholder"}
)
_FORM_FIELD_MAX_LENGTH_KEYS = _FORM_FIELD_COMMON_KEYS | {"maxLength"}
_ALLOWED_FORM_FIELD_KEYS: dict[str, frozenset[str]] = {
    "text": _FORM_FIELD_MAX_LENGTH_KEYS,
    "textarea": _FORM_FIELD_MAX_LENGTH_KEYS,
    "number": _FORM_FIELD_COMMON_KEYS,
    "select": _FORM_FIELD_COMMON_KEYS | {"options"},
    "checkbox": _FORM_FIELD_COMMON_KEYS - {"placeholder"},
}

#: 每种组件允许出现的属性（``type`` 必须存在）。
_ALLOWED_KEYS: dict[str, frozenset[str]] = {
    "heading": frozenset({"type", "text", "level"}),
    "text": frozenset({"type", "text"}),
    "card": frozenset({"type", "title", "text", "children"}),
    "list": frozenset(
        {"type", "items", "ordered", "source", "empty", "item"}
    ),
    "button": frozenset({"type", "label", "action"}),
    "link": frozenset({"type", "label", "href"}),
    "grid": frozenset({"type", "columns", "children"}),
    "divider": frozenset({"type"}),
    "stat": frozenset({"type", "source", "value_path", "label"}),
    "host": frozenset({"type", "component", "props"}),
    "split": frozenset({"type", "left", "right", "ratio"}),
    # C6：bundle = 插件目录内 .html 相对路径；height 由页面声明（前端仍会夹取上限）
    "c6": frozenset({"type", "bundle", "title", "height"}),
    # C2 表单：title + fields（字段描述数组）+ submit（POST 到本插件接口）
    "form": _ALLOWED_FORM_KEYS,
    # M1 听力播放器：音频地址 + 可选字幕 cue 列表
    "player": frozenset({"type", "src", "title", "cues"}),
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


# ---- 动态数据源（list / stat）----


def _validate_source_route(value: Any, path: str) -> str:
    """动态数据源的 route：插件**自己的**相对路径（不含插件前缀）。

    只接受 ``/words`` 这种形态：
    - 以 ``/`` 开头、且不是 ``//host``（协议相对地址）；
    - 不含 ``://``（协议/域名）、``..``（路径穿越）、反斜杠（WHATWG 会把
      ``/\\evil.com`` 解析成跨域）、``?`` / ``#``（查询串/片段，会让「路由存在性
      校验」对不上）、任何空白字符；
    - 其余字符限制为 ``A-Za-z0-9 / _ . -``。

    前端只会把它拼成同源 ``/api/v1/plugins/<plugin_id><route>``，不会跟随跳转，
    所以这里防的是「声明看起来像外链」和「把查询串塞进路径」这两类误用/绕过。
    """
    if not isinstance(value, str):
        _fail(path, "必须是字符串（插件自己的相对路径，如 /words）")
    if any(ch.isspace() for ch in value):
        _fail(path, "不能包含空白字符")
    route = _clean_text(value, path, MAX_SOURCE_ROUTE)
    if route.startswith("//"):
        _fail(path, "必须是相对路径，不允许协议相对地址（//host）")
    if "://" in route:
        _fail(path, "必须是插件自己的相对路径，不能包含协议/域名")
    if ".." in route:
        _fail(path, "不能包含 ..")
    if any(segment in (".", "..") for segment in route.split("/")):
        _fail(path, "不能包含 . 或 .. 路径段（浏览器会规范化路径，和注册路由对不上）")
    if "?" in route or "#" in route:
        _fail(path, "不能包含查询串或片段（? / #）")
    if "\\" in route:
        _fail(path, "不能包含反斜杠")
    if not route.startswith("/"):
        _fail(path, "必须以 / 开头")
    if not SOURCE_ROUTE_RE.match(route):
        _fail(path, "只能包含字母、数字、/ _ . -")
    return route


def _validate_source_method(value: Any, path: str) -> str:
    """动态数据源只读：method 只允许 GET（省略时默认 GET）。"""
    if value is None:
        return "GET"
    if not isinstance(value, str):
        _fail(path, "只支持 GET")
    method = value.strip().upper()
    if method != "GET":
        _fail(path, "动态数据源只支持 GET（页面不会用插件身份做写操作）")
    return method


def _validate_source_field_path(value: Any, path: str) -> str:
    """``items_path`` / ``value_path`` / ``total_path`` / item 映射的字段路径：``a.b.c``。

    与 ``FORBIDDEN_CONTEXT_KEYS`` 一致拒绝 ``__proto__`` / ``constructor`` / ``prototype``
    段：本期只读、没有写链路，但标准要统一，且避免未来「按字段路径合并/写回」时踩雷。
    """
    if not isinstance(value, str):
        _fail(path, "必须是字符串（记录里的字段路径，如 words / data.items）")
    if any(ch.isspace() for ch in value):
        _fail(path, "不能包含空白字符")
    text = value.strip()
    if not text:
        _fail(path, "不能为空")
    if len(text) > MAX_SOURCE_FIELD_PATH:
        _fail(path, f"超过 {MAX_SOURCE_FIELD_PATH} 字符上限")
    if not SOURCE_FIELD_PATH_RE.match(text):
        _fail(
            path,
            "只允许点分简单 key（如 words / data.items），不允许数组下标、空格或特殊字符",
        )
    for segment in text.split("."):
        if segment in FORBIDDEN_CONTEXT_KEYS:
            _fail(path, f"字段路径不能包含保留名 {segment!r}（__proto__/constructor/prototype）")
    return text


def _validate_source_params(value: Any, path: str) -> dict[str, str]:
    """动态数据源的 GET query 参数：≤5 个扁平标量，key/value 只允许字母数字 ``_-.``。

    参数会被拼成 URLSearchParams（前端用 URLSearchParams 编码，后端再校验一遍），
    不允许嵌套对象/数组/空格/控制字符——避免借参数做注入或把查询串塞进 route。
    """
    if value is None:
        return {}
    if not isinstance(value, dict):
        _fail(path, "必须是键值对象（最多 5 个标量参数）")
    if len(value) > MAX_SOURCE_PARAMS:
        _fail(path, f"最多 {MAX_SOURCE_PARAMS} 个参数（当前 {len(value)}）")
    cleaned: dict[str, str] = {}
    for key, raw in value.items():
        if not isinstance(key, str) or not SOURCE_PARAM_RE.match(key):
            _fail(
                path,
                f"参数名不合法：{key!r}（只允许字母/数字/_/-/.，最长 {MAX_SOURCE_PARAM_LEN}）",
            )
        if isinstance(raw, bool):
            text = "true" if raw else "false"
        elif isinstance(raw, int):
            text = str(raw)
        elif isinstance(raw, float):
            if not math.isfinite(raw):
                _fail(f"{path}.{key}", "数字必须是有限值")
            text = str(raw)
        elif isinstance(raw, str):
            text = raw
        else:
            _fail(f"{path}.{key}", "只支持字符串/数字/布尔")
        if not SOURCE_PARAM_RE.match(text):
            _fail(
                f"{path}.{key}",
                f"参数值只允许字母/数字/_/-/.，最长 {MAX_SOURCE_PARAM_LEN}",
            )
        cleaned[key] = text
    return cleaned


def _validate_dynamic_source(value: Any, path: str, *, kind: str) -> dict:
    """校验 list / stat 的 ``source``，返回归一化后的对象。"""
    if not isinstance(value, dict):
        _fail(path, "必须是对象 {route, method, ...}")
    allowed = _ALLOWED_LIST_SOURCE_KEYS if kind == "list" else _ALLOWED_STAT_SOURCE_KEYS
    unknown = set(value) - allowed
    if unknown:
        _fail(
            path,
            f"动态数据源不支持属性 {sorted(unknown, key=str)}（允许：{sorted(allowed)}）",
        )
    if "route" not in value:
        _fail(path + ".route", "缺少 route")
    cleaned: dict[str, Any] = {
        "route": _validate_source_route(value.get("route"), path + ".route"),
        "method": _validate_source_method(value.get("method"), path + ".method"),
    }
    if "params" in value:
        cleaned["params"] = _validate_source_params(value.get("params"), path + ".params")
    if kind == "list":
        if "items_path" not in value:
            _fail(
                path + ".items_path",
                "动态列表必须声明 items_path（记录数组在接口响应里的字段路径）",
            )
        cleaned["items_path"] = _validate_source_field_path(
            value.get("items_path"), path + ".items_path"
        )
        if "total_path" in value:
            cleaned["total_path"] = _validate_source_field_path(
                value.get("total_path"), path + ".total_path"
            )
    return cleaned


def _validate_item_mapping(value: Any, path: str) -> dict:
    """动态列表的 ``item`` 映射：title/subtitle/badge 是字段路径，``dict`` 是布尔开关。

    ``dict: true`` 表示把 title 当英文单词渲染（前端挂悬停查词/点击发音），
    用于生词本这类"列表里就是单词"的场景。
    """
    if not isinstance(value, dict):
        _fail(path, "必须是对象 {title, subtitle, badge}")
    unknown = set(value) - _ALLOWED_ITEM_KEYS
    if unknown:
        _fail(
            path,
            f"item 映射不支持属性 {sorted(unknown, key=str)}（允许：{sorted(_ALLOWED_ITEM_KEYS)}）",
        )
    cleaned: dict[str, Any] = {}
    for key in ("title", "subtitle", "badge", "audio"):
        if key in value:
            cleaned[key] = _validate_source_field_path(value[key], f"{path}.{key}")
    if "dict" in value:
        if not isinstance(value["dict"], bool):
            _fail(path + ".dict", "必须是布尔值")
        cleaned["dict"] = value["dict"]
    if not cleaned or set(cleaned) == {"dict"}:
        _fail(path, "至少声明 title / subtitle / badge / audio 之一")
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


# ---- 表单（C2 form）----


def _validate_field_name(value: Any, path: str) -> str:
    """表单字段名：提交体 JSON 的键，必须是小写字母开头的 [a-z0-9_]，最长 32。

    与 ``CONTEXT_KEY_RE`` 同一套字符集，并拒绝 ``__proto__`` 等保留名——
    前端会把这些键展开进对象，跨语言的原型链语义必须在这里挡掉。
    """
    if not isinstance(value, str):
        _fail(path, "字段名必须是小写字母开头的 [a-z0-9_]，最长 32")
    if value in FORBIDDEN_CONTEXT_KEYS:
        _fail(path, f"字段名 {value!r} 保留，不允许作为表单字段")
    if not FORM_FIELD_NAME_RE.match(value):
        _fail(path, "字段名必须是小写字母开头的 [a-z0-9_]，最长 32")
    return value


def _validate_select_options(value: Any, path: str) -> list[str]:
    """select 字段的选项：1~20 个非空单行字符串，不能重复。"""
    if not isinstance(value, list) or not value:
        _fail(path, "必须是 1~20 个非空字符串的数组")
    if len(value) > MAX_SELECT_OPTIONS:
        _fail(path, f"最多 {MAX_SELECT_OPTIONS} 个选项（当前 {len(value)}）")
    cleaned: list[str] = []
    for i, item in enumerate(value):
        text = _clean_text(item, f"{path}[{i}]", MAX_SELECT_OPTION_TEXT)
        if text in cleaned:
            _fail(f"{path}[{i}]", f"选项重复：{text!r}")
        cleaned.append(text)
    return cleaned


def _validate_form_field(value: Any, path: str) -> dict:
    """校验一个表单字段描述 ``{name, label, type, required, placeholder?, ...}``。

    属性按字段类型分别白名单：``maxLength`` 只给 text/textarea、``options`` 只给
    select、checkbox 不吃 placeholder；写了不支持的属性直接报错（与组件白名单一致）。
    """
    if not isinstance(value, dict):
        _fail(path, "字段必须是对象 {name, label, type, ...}")
    field_type = value.get("type")
    if not isinstance(field_type, str) or field_type not in FORM_FIELD_TYPES:
        _fail(
            path + ".type",
            f"未知字段类型 {field_type!r}（允许：{', '.join(sorted(FORM_FIELD_TYPES))}）",
        )
    allowed = _ALLOWED_FORM_FIELD_KEYS[field_type]
    unknown = set(value) - allowed
    if unknown:
        _fail(
            path,
            f"字段 {field_type} 不支持属性 {sorted(unknown)}（允许：{sorted(allowed)}）",
        )

    cleaned: dict[str, Any] = {"type": field_type}
    cleaned["name"] = _validate_field_name(value.get("name"), path + ".name")
    cleaned["label"] = _clean_text(value.get("label"), path + ".label", MAX_FIELD_LABEL)
    required = value.get("required", False)
    if not isinstance(required, bool):
        _fail(path + ".required", "必须是布尔值")
    cleaned["required"] = required

    if "placeholder" in value:
        placeholder = _clean_text(
            value.get("placeholder"),
            path + ".placeholder",
            MAX_FIELD_PLACEHOLDER,
            required=False,
        )
        if placeholder:
            cleaned["placeholder"] = placeholder

    if field_type in FORM_FIELD_DEFAULT_MAX_LENGTH:
        max_length = value.get("maxLength", FORM_FIELD_DEFAULT_MAX_LENGTH[field_type])
        if (
            not isinstance(max_length, int)
            or isinstance(max_length, bool)
            or not 1 <= max_length <= MAX_FIELD_MAX_LENGTH
        ):
            _fail(
                path + ".maxLength",
                f"只支持 1~{MAX_FIELD_MAX_LENGTH} 的整数",
            )
        cleaned["maxLength"] = max_length

    if field_type == "select":
        cleaned["options"] = _validate_select_options(
            value.get("options"), path + ".options"
        )
    return cleaned


def _validate_form_submit(value: Any, path: str) -> dict:
    """表单提交动作 ``{label, route, method, success_text?, reset?}``。

    ``route`` 与动态数据源（``source.route``）**同一套白名单**：只能是本插件自己的
    相对路径（不含插件前缀），写法和 ``source.route`` 完全一致；是否存在由 registry
    在插件加载完成后按 ``api.routes`` 校验（找不到只降级该页面）。
    ``method`` 只允许 POST：表单是写操作，v1 不提供「用 GET 提交表单」。
    """
    if not isinstance(value, dict):
        _fail(path, "必须是对象 {label, route, method, ...}")
    unknown = set(value) - _ALLOWED_FORM_SUBMIT_KEYS
    if unknown:
        _fail(
            path,
            f"表单提交不支持属性 {sorted(unknown)}"
            f"（允许：{sorted(_ALLOWED_FORM_SUBMIT_KEYS)}）",
        )
    cleaned: dict[str, Any] = {
        "label": _clean_text(value.get("label"), path + ".label", MAX_SUBMIT_LABEL),
        "route": _validate_source_route(value.get("route"), path + ".route"),
    }
    method = value.get("method", "POST")
    if not isinstance(method, str) or method.strip().upper() != "POST":
        _fail(path + ".method", "表单提交只支持 POST（页面不会用插件身份做其它写操作）")
    cleaned["method"] = "POST"
    success_text = _clean_text(
        value.get("success_text"),
        path + ".success_text",
        MAX_SUBMIT_SUCCESS_TEXT,
        required=False,
    )
    if success_text:
        cleaned["success_text"] = success_text
    reset = value.get("reset", False)
    if not isinstance(reset, bool):
        _fail(path + ".reset", "必须是布尔值")
    cleaned["reset"] = reset
    return cleaned


def _validate_form(value: dict, path: str) -> dict:
    """校验 ``form`` 节点：标题 + ≤10 个字段 + 提交动作。"""
    cleaned: dict[str, Any] = {"type": "form"}
    title = _clean_text(
        value.get("title"), path + ".title", MAX_FORM_TITLE, required=False
    )
    if title:
        cleaned["title"] = title
    fields = value.get("fields")
    if not isinstance(fields, list) or not fields:
        _fail(path + ".fields", "必须是非空字段数组")
    if len(fields) > MAX_FORM_FIELDS:
        _fail(path + ".fields", f"最多 {MAX_FORM_FIELDS} 个字段（当前 {len(fields)}）")
    cleaned_fields: list[dict] = []
    names: set[str] = set()
    for i, field in enumerate(fields):
        field_path = f"{path}.fields[{i}]"
        cleaned_field = _validate_form_field(field, field_path)
        if cleaned_field["name"] in names:
            _fail(field_path + ".name", f"字段名重复：{cleaned_field['name']!r}")
        names.add(cleaned_field["name"])
        cleaned_fields.append(cleaned_field)
    cleaned["fields"] = cleaned_fields
    if "submit" not in value:
        _fail(path + ".submit", "form 必须声明 submit 提交动作")
    cleaned["submit"] = _validate_form_submit(value.get("submit"), path + ".submit")
    return cleaned


def validate_form_request_body(raw: Any) -> dict[str, Any]:
    """校验一次 C2 表单提交的请求体（宿主中间件调用，服务端真实边界）。

    前端在 ``X-Zhishi-Plugin-Form: 1`` 的请求里声明「这是表单提交」；后端据此
    强制与声明/文档一致的契约（普通插件 POST 不带该头，行为不变）：

    - 体积 ≤ ``MAX_FORM_BODY_BYTES``（64KB）→ 否则 413 ``PLUGIN_FORM_PAYLOAD_TOO_LARGE``；
    - 合法 UTF-8 JSON、顶层必须是对象（不能是数组/标量）→ 否则 400；
    - 扁平标量：值只能是字符串 / 整数 / 有限浮点 / 布尔，**不允许**嵌套对象、数组、
      null（textarea 的换行属于正文，不在这里拒绝）；
    - 键数 ≤ ``MAX_FORM_FIELDS``；键名走 ``FORM_FIELD_NAME_RE`` 并拒绝
      ``__proto__`` / ``constructor`` / ``prototype``（原型链语义保留名）；
    - 字符串值 ≤ ``MAX_FORM_VALUE_CHARS`` 字符（字段 ``maxLength`` 上限）。
    """
    if not isinstance(raw, (bytes, bytearray)):
        raise AppError(
            "表单提交体不合法", status_code=400, code="PLUGIN_FORM_INVALID"
        )
    if len(raw) > MAX_FORM_BODY_BYTES:
        raise AppError(
            f"表单提交体超过 {MAX_FORM_BODY_BYTES} 字节上限（当前 {len(raw)}）",
            status_code=413,
            code="PLUGIN_FORM_PAYLOAD_TOO_LARGE",
        )
    try:
        data = json.loads(bytes(raw).decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise AppError(
            "表单提交体必须是合法 JSON", status_code=400, code="PLUGIN_FORM_INVALID"
        ) from None
    if not isinstance(data, dict):
        raise AppError(
            "表单提交体顶层必须是 JSON 对象", status_code=400, code="PLUGIN_FORM_INVALID"
        )
    if len(data) > MAX_FORM_FIELDS:
        raise AppError(
            f"表单最多 {MAX_FORM_FIELDS} 个字段（当前 {len(data)}）",
            status_code=400,
            code="PLUGIN_FORM_INVALID",
        )
    cleaned: dict[str, Any] = {}
    for key, value in data.items():
        if not isinstance(key, str) or not FORM_FIELD_NAME_RE.match(key):
            raise AppError(
                "表单字段名不合法（小写字母开头，只含小写字母/数字/下划线，最长 32）",
                status_code=400,
                code="PLUGIN_FORM_INVALID",
            )
        if key in FORBIDDEN_CONTEXT_KEYS:
            raise AppError(
                f"表单字段名 {key!r} 保留", status_code=400, code="PLUGIN_FORM_INVALID"
            )
        if isinstance(value, bool):
            cleaned[key] = value
        elif isinstance(value, int):
            cleaned[key] = value
        elif isinstance(value, float):
            if not math.isfinite(value):
                raise AppError(
                    "表单数字必须是有限值", status_code=400, code="PLUGIN_FORM_INVALID"
                )
            cleaned[key] = value
        elif isinstance(value, str):
            if len(value) > MAX_FORM_VALUE_CHARS:
                raise AppError(
                    f"表单字段 {key!r} 超过 {MAX_FORM_VALUE_CHARS} 字符上限",
                    status_code=400,
                    code="PLUGIN_FORM_INVALID",
                )
            cleaned[key] = value
        else:
            raise AppError(
                "表单字段值只支持字符串/数字/布尔",
                status_code=400,
                code="PLUGIN_FORM_INVALID",
            )
    return cleaned


# ---- 听力播放器（M1 player 节点）----


def _validate_player_cues(value: Any, path: str) -> list[dict]:
    """校验 player 的字幕 cue 列表：``[{start, end, text?}]``，秒、按 start 升序。

    约束刻意简单：前端播放器只需要「点一句跳到 start」，所以要求：
    - 每条是对象，属性只允许 start / end / text；
    - start / end 是有限数字，且 ``0 <= start < end <= 24h``；
    - 列表按 start 升序（允许相邻/重叠，前端仍能按 start 找到当前句）；
    - text 可选、单行、≤300 字符（控制符/双向控制符照拒，复用页面文本规则）。

    非法声明在注册期直接失败：播放器拿不到可信时间轴时，宁可不给 cue（前端显示
    「没有逐句时间」），也不要渲染一个跳错位置的时间轴。
    """
    if value is None:
        return []
    if not isinstance(value, list):
        _fail(path, "cues 必须是数组 [{start, end, text?}]")
    if len(value) > MAX_PLAYER_CUES:
        _fail(path, f"最多 {MAX_PLAYER_CUES} 条 cue（当前 {len(value)}）")

    cleaned: list[dict] = []
    last_start = -1.0
    for i, item in enumerate(value):
        item_path = f"{path}[{i}]"
        if not isinstance(item, dict):
            _fail(item_path, "cue 必须是对象 {start, end, text?}")
        unknown = set(item) - _ALLOWED_PLAYER_CUE_KEYS
        if unknown:
            _fail(
                item_path,
                f"cue 不支持属性 {sorted(unknown, key=str)}"
                f"（允许：{sorted(_ALLOWED_PLAYER_CUE_KEYS)}）",
            )
        for key in ("start", "end"):
            raw = item.get(key)
            if (
                not isinstance(raw, (int, float))
                or isinstance(raw, bool)
                or not math.isfinite(float(raw))
            ):
                _fail(f"{item_path}.{key}", "必须是有限的数字（秒）")
        start = float(item["start"])
        end = float(item["end"])
        if start < 0 or end <= start:
            _fail(item_path, "必须满足 0 <= start < end")
        if end > MAX_PLAYER_SECONDS:
            _fail(item_path, f"时间不能超过 {MAX_PLAYER_SECONDS} 秒（24 小时）")
        if start < last_start:
            _fail(item_path + ".start", "cues 必须按 start 升序排列")
        last_start = start

        cue: dict[str, Any] = {"start": start, "end": end}
        if "text" in item:
            text = _clean_text(
                item.get("text"),
                item_path + ".text",
                MAX_PLAYER_CUE_TEXT,
                required=False,
            )
            if text:
                cue["text"] = text
        cleaned.append(cue)
    return cleaned


def _validate_player(value: dict, path: str) -> dict:
    """校验 ``{type:"player", src, title?, cues?}``（M1 最小播放器节点）。"""
    cleaned: dict[str, Any] = {
        "type": "player",
        # 与 link 同一套地址规则：站内绝对路径或 https 外链（拒绝 javascript:/data:/反斜杠）
        "src": validate_href(value.get("src"), path + ".src"),
    }
    title = _clean_text(
        value.get("title"), path + ".title", MAX_PLAYER_TITLE, required=False
    )
    if title:
        cleaned["title"] = title
    cues = _validate_player_cues(value.get("cues"), path + ".cues")
    if cues:
        cleaned["cues"] = cues
    return cleaned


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
        if "source" in node:
            # 动态列表：source 与静态 items/ordered 互斥（免得让人猜哪个生效）
            extra = set(node) - _ALLOWED_DYNAMIC_LIST_KEYS
            if extra:
                _fail(
                    path,
                    f"动态列表不支持属性 {sorted(extra, key=str)}"
                    f"（允许：{sorted(_ALLOWED_DYNAMIC_LIST_KEYS)}；"
                    "要静态列表请去掉 source 改用 items）",
                )
            cleaned["source"] = _validate_dynamic_source(
                node.get("source"), path + ".source", kind="list"
            )
            empty = _clean_text(
                node.get("empty"), path + ".empty", MAX_DYNAMIC_EMPTY, required=False
            )
            if empty:
                cleaned["empty"] = empty
            if "item" in node:
                cleaned["item"] = _validate_item_mapping(node.get("item"), path + ".item")
        else:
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

    elif node_type == "stat":
        if "source" not in node:
            _fail(path + ".source", "stat 必须声明 source（要拉取的本插件接口）")
        if "value_path" not in node:
            _fail(path + ".value_path", "stat 必须声明 value_path（数字在响应里的字段路径）")
        cleaned["source"] = _validate_dynamic_source(
            node.get("source"), path + ".source", kind="stat"
        )
        cleaned["value_path"] = _validate_source_field_path(
            node.get("value_path"), path + ".value_path"
        )
        cleaned["label"] = _clean_text(
            node.get("label"), path + ".label", MAX_DYNAMIC_LABEL
        )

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

    elif node_type == "form":
        # 表单字段是 form 的 ``fields`` 描述数组（不是通用组件子节点），
        # 所以字段数/字段属性白名单都在 _validate_form 里单独校验。
        cleaned = _validate_form(node, path)

    elif node_type == "player":
        # M1 听力播放器：音频地址 + 可选字幕 cue（规则见 _validate_player）。
        cleaned = _validate_player(node, path)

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

    elif node_type == "c6":
        # bundle 路径规则（小写 ASCII 相对路径、拒绝 .. / 绝对路径 / 反斜杠 /
        # URL / 大小写别名 / 符号链接…）全部集中在 plugins/c6.py，页面层只负责
        # 把 AppError 转成页面声明的错误码（非法声明 → 插件加载失败，fail fast）。
        from . import c6 as c6_module

        try:
            cleaned["bundle"] = c6_module.normalize_bundle_path(node.get("bundle"))
        except AppError as exc:
            _fail(path + ".bundle", exc.message)
        title = _clean_text(
            node.get("title"), path + ".title", c6_module.MAX_TITLE_CHARS, required=False
        )
        if title:
            cleaned["title"] = title
        height = node.get("height", c6_module.DEFAULT_HEIGHT)
        if (
            not isinstance(height, int)
            or isinstance(height, bool)
            or not c6_module.MIN_HEIGHT <= height <= c6_module.MAX_HEIGHT
        ):
            _fail(
                path + ".height",
                f"height 只支持 {c6_module.MIN_HEIGHT}~{c6_module.MAX_HEIGHT} 的整数",
            )
        cleaned["height"] = height

    # divider 只有 type，上面已经处理完
    return cleaned


def _node_uses_host(node: Any, depth: int = 0) -> bool:
    if depth > MAX_LAYOUT_WALK_DEPTH or not isinstance(node, dict):
        return False
    node_type = node.get("type")
    if node_type == "host":
        return True
    if node_type == "button":
        action = node.get("action")
        return isinstance(action, dict) and action.get("type") == "host"
    if node_type == "split":
        return _node_uses_host(node.get("left"), depth + 1) or _node_uses_host(
            node.get("right"), depth + 1
        )
    children = node.get("children")
    if isinstance(children, list):
        return any(_node_uses_host(child, depth + 1) for child in children)
    return False


def layout_uses_host(layout: Any) -> bool:
    """组件树里是否用了宿主组件（host 节点或 button 的 host 动作）。

    ``registry`` 用它做两件事：注册时要求 ``host_ui`` 权限；外部插件加载后
    按 trust 级别决定保留还是降级。读路径也可能拿到插件直接改写的畸形页面，
    所以 walker 有 ``MAX_LAYOUT_WALK_DEPTH`` 兜底（不会 RecursionError）。
    """
    if isinstance(layout, list):
        return any(_node_uses_host(node) for node in layout)
    return _node_uses_host(layout)


def count_host_nodes(layout: Any, depth: int = 0) -> int:
    """组件树里的 host 节点数量（不含 button 的 host 动作）。

    前端一个页面只维护一个 host 句柄（一个 Tina 面板），一页多个 host 会互相串台、
    还会创建多个聊天会话；注册阶段直接限制 ``MAX_HOST_NODES_PER_PAGE``。
    """
    if depth > MAX_LAYOUT_WALK_DEPTH:
        return 0
    if isinstance(layout, list):
        return sum(count_host_nodes(node, depth + 1) for node in layout)
    if not isinstance(layout, dict):
        return 0
    total = 1 if layout.get("type") == "host" else 0
    for side in ("left", "right"):
        total += count_host_nodes(layout.get(side), depth + 1)
    children = layout.get("children")
    if isinstance(children, list):
        total += sum(count_host_nodes(child, depth + 1) for child in children)
    return total


def _walk_layout_nodes(layout: Any, depth: int = 0):
    """防御式遍历组件树，逐个产出**节点 dict**（读路径畸形页面的统一入口）。

    深度上限 ``MAX_LAYOUT_WALK_DEPTH``：注册期校验过的页面最多 ``MAX_DEPTH`` 层，
    这里兜住插件在 register() 返回后直接改写 ``api.pages`` 塞进来的超深/畸形树。
    """
    if depth > MAX_LAYOUT_WALK_DEPTH:
        return
    if isinstance(layout, list):
        for item in layout:
            yield from _walk_layout_nodes(item, depth + 1)
        return
    if not isinstance(layout, dict):
        return
    yield layout
    for side in ("left", "right"):
        yield from _walk_layout_nodes(layout.get(side), depth + 1)
    yield from _walk_layout_nodes(layout.get("children"), depth + 1)


def layout_uses_c6(layout: Any) -> bool:
    """组件树里是否用了 C6 组件（sandbox iframe）。"""
    return any(node.get("type") == "c6" for node in _walk_layout_nodes(layout))


def count_c6_nodes(layout: Any) -> int:
    """组件树里的 C6 组件数量（注册阶段限制每页最多 1 个）。"""
    return sum(1 for node in _walk_layout_nodes(layout) if node.get("type") == "c6")


def c6_bundle_entries(layout: Any) -> list[str]:
    """组件树里的 C6 bundle 相对路径（供 registry 做文件存在性校验/降级）。"""
    entries: list[str] = []
    for node in _walk_layout_nodes(layout):
        if node.get("type") != "c6":
            continue
        bundle = node.get("bundle")
        if isinstance(bundle, str) and bundle:
            entries.append(bundle)
    return entries


def first_c6_node(layout: Any) -> Optional[dict]:
    """第一个 C6 节点（页面只允许 1 个，端点取 title/height 用）。"""
    for node in _walk_layout_nodes(layout):
        if node.get("type") == "c6":
            return node
    return None


def first_c6_bundle(layout: Any) -> Optional[str]:
    entries = c6_bundle_entries(layout)
    return entries[0] if entries else None


def _node_is_dynamic(node: Any) -> bool:
    """带 ``source`` 的 list / stat 都算动态数据组件。"""
    if not isinstance(node, dict):
        return False
    node_type = node.get("type")
    if node_type == "stat":
        return True
    return node_type == "list" and isinstance(node.get("source"), dict)


def count_dynamic_nodes(layout: Any, depth: int = 0) -> int:
    """组件树里的动态数据组件数量（list 带 source / stat）。

    每页限制 ``MAX_DYNAMIC_NODES_PER_PAGE``：一个页面开太多请求会放大后端压力，
    失败态也会叠成一屏；需要更多内容请拆页面。深度有 ``MAX_LAYOUT_WALK_DEPTH``
    兜底（读路径畸形页面不能把递归打爆）。
    """
    if depth > MAX_LAYOUT_WALK_DEPTH:
        return 0
    if isinstance(layout, list):
        return sum(count_dynamic_nodes(node, depth + 1) for node in layout)
    if not isinstance(layout, dict):
        return 0
    total = 1 if _node_is_dynamic(layout) else 0
    for side in ("left", "right"):
        total += count_dynamic_nodes(layout.get(side), depth + 1)
    children = layout.get("children")
    if isinstance(children, list):
        total += sum(count_dynamic_nodes(child, depth + 1) for child in children)
    return total


def dynamic_source_entries(layout: Any) -> list[dict]:
    """组件树里所有动态数据源（``{route, method}``），供 registry 做路由存在性校验。

    route 是**插件相对路径**（如 ``/words``），method 已归一化成大写；
    返回顺序稳定（先序遍历），方便测试与 warning 文案。

    递归深度上限 ``MAX_LAYOUT_WALK_DEPTH``：注册期校验过的页面最多 MAX_DEPTH 层，
    这里只是防「插件在 register() 返回后直接改写 ``api.pages`` / 塞超深 JSON」
    把 /plugins-ui/pages 和设置页打成 500（P3-8）。
    """
    entries: list[dict] = []

    def walk(node: Any, depth: int) -> None:
        if depth > MAX_LAYOUT_WALK_DEPTH:
            return
        if isinstance(node, list):
            for item in node:
                walk(item, depth + 1)
            return
        if not isinstance(node, dict):
            return
        if _node_is_dynamic(node):
            source = node.get("source")
            if isinstance(source, dict) and isinstance(source.get("route"), str):
                entries.append(
                    {
                        "route": source["route"],
                        "method": str(source.get("method") or "GET").upper(),
                    }
                )
        for side in ("left", "right"):
            walk(node.get(side), depth + 1)
        walk(node.get("children"), depth + 1)

    walk(layout, 0)
    return entries


# ---- 表单（form）walker ----


def count_forms(layout: Any) -> int:
    """组件树里的 form 节点数量（注册阶段限制 ``MAX_FORMS_PER_PAGE``）。"""
    return sum(1 for node in _walk_layout_nodes(layout) if node.get("type") == "form")


def count_player_nodes(layout: Any) -> int:
    """组件树里的 player 节点数量（注册阶段限制 ``MAX_PLAYER_NODES_PER_PAGE``）。"""
    return sum(1 for node in _walk_layout_nodes(layout) if node.get("type") == "player")


def form_submit_entries(layout: Any) -> list[dict]:
    """组件树里所有表单提交动作（``{route, method: "POST"}``）。

    registry 用它做**路由存在性校验**：``submit.route`` 必须是本插件已注册的 POST
    路由。返回顺序稳定（先序遍历），method 固定大写 ``POST``，方便测试与 warning 文案。
    深度由 ``_walk_layout_nodes`` 的 ``MAX_LAYOUT_WALK_DEPTH`` 兜底。
    """
    entries: list[dict] = []
    for node in _walk_layout_nodes(layout):
        if node.get("type") != "form":
            continue
        submit = node.get("submit")
        if isinstance(submit, dict) and isinstance(submit.get("route"), str):
            entries.append({"route": submit["route"], "method": "POST"})
    return entries


def submit_source_entries(layout: Any) -> list[dict]:
    """页面引用的**写接口**（目前只有 form 的 submit）——registry 路由校验用。"""
    return form_submit_entries(layout)


def form_limits_problem(layout: Any) -> Optional[str]:
    """读路径复核 form 数量/字段数（防插件加载后改写 ``api.pages`` 绕过注册期上限）。

    注册期 ``build_page`` 已经卡过 ≤2 表单、≤10 字段；但插件可以在 ``register()``
    返回后直接改写 ``api.pages``（或延迟注册），读路径必须再夹一次。返回可读问题
    描述（供 registry 降级 + warning）；``None`` 表示正常。walker 有
    ``MAX_LAYOUT_WALK_DEPTH`` 兜底，不会 RecursionError。
    """
    forms = 0
    for node in _walk_layout_nodes(layout):
        if node.get("type") != "form":
            continue
        forms += 1
        fields = node.get("fields")
        if not isinstance(fields, list) or not fields:
            return "表单字段结构非法（fields 必须是非空数组）"
        if len(fields) > MAX_FORM_FIELDS:
            return f"表单字段数 {len(fields)} 超过上限 {MAX_FORM_FIELDS}"
    if forms > MAX_FORMS_PER_PAGE:
        return f"表单数 {forms} 超过每页上限 {MAX_FORMS_PER_PAGE}"
    return None


def build_page(
    plugin_id: str,
    name: Any,
    layout: Any,
    *,
    title: Any = None,
    icon: Any = None,
    nav: Any = None,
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

    dynamic_count = count_dynamic_nodes(cleaned_layout)
    if dynamic_count > MAX_DYNAMIC_NODES_PER_PAGE:
        _fail(
            "layout",
            f"每页最多 {MAX_DYNAMIC_NODES_PER_PAGE} 个动态数据组件"
            f"（当前 {dynamic_count}）；需要更多请拆成多个页面",
        )

    c6_count = count_c6_nodes(cleaned_layout)
    if c6_count > MAX_C6_NODES_PER_PAGE:
        _fail(
            "layout",
            f"每页最多 {MAX_C6_NODES_PER_PAGE} 个 C6 组件（当前 {c6_count}）；"
            "需要多个自定义界面请拆成多个页面",
        )

    form_count = count_forms(cleaned_layout)
    if form_count > MAX_FORMS_PER_PAGE:
        _fail(
            "layout",
            f"每页最多 {MAX_FORMS_PER_PAGE} 个表单（当前 {form_count}）；"
            "需要更多表单请拆成多个页面",
        )

    player_count = count_player_nodes(cleaned_layout)
    if player_count > MAX_PLAYER_NODES_PER_PAGE:
        _fail(
            "layout",
            f"每页最多 {MAX_PLAYER_NODES_PER_PAGE} 个 player 组件（当前 {player_count}）；"
            "多个音频段请拆成多个页面",
        )

    clean_icon: str | None = None
    if icon is not None:
        if not isinstance(icon, str) or not ICON_RE.match(icon):
            _fail("icon", "必须是小写字母/数字/连字符，最长 40")
        clean_icon = icon

    clean_nav = "plugins"
    if nav is not None:
        if not isinstance(nav, str) or nav not in {"plugins", "main", "learning"}:
            _fail("nav", "页面分组只能是 plugins / main / learning")
        clean_nav = nav

    payload = {
        "name": name,
        "title": page_title,
        "icon": clean_icon,
        "nav": clean_nav,
        "layout": cleaned_layout,
    }
    text = json.dumps(payload, ensure_ascii=False)
    if len(text.encode("utf-8")) > MAX_PAGE_BYTES:
        _fail("layout", f"页面序列化后超过 {MAX_PAGE_BYTES} 字节上限")
    return payload
