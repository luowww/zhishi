"""英语生词本：官方 reference 插件（数据 + 页面 + 技能 + 提示词 + 生命周期）。

这个插件不是一个"演示壳"，而是把 P2（``api.data``）、P3（``api.page`` / host
组件）、P4（``api.prompt`` / ``api.skill`` / 生命周期 / 业务事件）**拼成一个真实
可用的小产品**，同时作为开发者照抄的范本。逐行讲解见
``docs/english-wordbook-plugin.md``。

用了哪些面（对照 ``plugins/api.py``）：

- ``api.data``（namespace ``words``）：用户级、跨端同步的生词卡；``record_id``
  是 ``NFC(word.casefold())`` 的 sha1 前 16 位，不同单词不会静默合并；
- ``api.tool``：``english_wordbook_add / due / review / stats``，Tina 直接调用；
- ``api.route``：``GET /words``（分页）、``GET /stats``，调试 / 未来页面用；
- ``api.page``：``wordbook`` 页，``split`` 左栏嵌 ``host: tina.chat``；右栏
  ``stat``（总词数）+ ``list``（词表 word/meaning/phonetic，C2 动态数据绑定到
  ``GET /stats``、``GET /words``）+ 两个 host 动作按钮（把消息和
  ``plugin_context`` 交给 Tina）；
- ``api.prompt``：一条 ``chat/system/append`` 规则，告诉模型何时用这些工具；
- ``api.skill``：「单词讲解」「背单词」两个技能，``tools`` 引用本插件工具；
- ``api.state``：懒播种标记（用户级、不上云）；
- ``api.on_install / on_uninstall``：**外部副本**的安装/卸载演示（内置插件由
  registry 直接加载，不会走安装生命周期；见下）；
- ``api.on_event``：订阅 ``answer.graded``，只写插件日志，不做业务耦合。

**注册顺序很重要**：``@api.tool`` 注册的工具必须先于 ``api.skill(tools=[...])``，
否则注册期校验会报「引用的工具未在本插件注册」。另外 **``register()`` 里不要碰
``api.data``**（启动预加载时未登录会抛 401），数据操作全部放到工具 / 路由 /
生命周期钩子里，由它们各自做未登录降级。

**为什么示例词是「懒播种」而不是安装时播种**：内置插件是 registry 在启动时
直接 ``register(api)`` 加载的，不会调用 ``run_lifecycle("install")``，而且内置
插件不可卸载——``on_install`` 在内置形态下永远不会执行。所以示例词放在真实入口
（``due`` / ``stats`` 工具、``GET /words`` / ``GET /stats``）首次访问时补，
用 ``api.state`` 里的标记保证幂等；``on_install`` 只对**搬成外部插件**的副本有意义。
"""

from __future__ import annotations

from ....core.errors import AppError
from . import routes, store, tools

PLUGIN = {
    "id": "english_wordbook",
    "name": "英语生词本",
    "description": (
        "生词本 + 简单间隔重复：api.data 数据、Tina 工具、声明式页面、技能、"
        "提示词、生命周期全覆盖的官方参考插件"
    ),
    "default_enabled": True,
}

#: 示例词（真正的播种在 ``store.ensure_seeded``；这里只做对外可读的引用）。
SEED_WORDS: tuple[dict, ...] = store.SAMPLE_WORDS

#: 提示词片段：只写「什么时候用工具」的规则（≤200 字），不写具体词。
PROMPT_RULE = (
    "用户提到背单词、复习、生词本、单词本，或问「今天该复习什么」时："
    "先用 english_wordbook_due 查待复习词，再逐词提问并按回答调用 "
    "english_wordbook_review；用户要收藏新词时调用 english_wordbook_add。"
    "不要编造生词本里没有的词。"
)


def register(api) -> None:
    """把生词本的全部能力注册到宿主（只注册，不读写数据）。"""

    # ---- 1. 路由：GET /words（分页）、GET /stats ----
    for path, handler, methods in routes.build_routes(api):
        api.route(path, handler, methods=methods)

    # ---- 2. 工具：必须早于 api.skill(tools=[...]) ----
    for tool_fn in tools.build_tools(api):
        api.tool(tool_fn)

    # ---- 3. 声明式页面：左栏嵌 Tina，右栏统计 + 词表 + 两个 host 动作按钮 ----
    # 右栏的 stat / list 是 **C2 动态数据组件**：声明 source 指向本插件自己的
    # GET /stats、GET /words，由前端同源拉取后渲染（插件不写任何前端代码）。
    # 未登录时接口 401 → 前端显示错误态/重试；页面声明本身不依赖登录态。
    api.page(
        "wordbook",
        {
            "type": "split",
            "ratio": 0.5,
            "left": {
                "type": "host",
                "component": "tina.chat",
                "props": {
                    "compact": True,
                    "title": "Tina · 生词本",
                    "placeholder": "让我考考你，或者帮你记一个新词…",
                    "context": {"from": "wordbook"},
                },
            },
            "right": {
                "type": "grid",
                "columns": 1,
                "children": [
                    {"type": "heading", "text": "生词本", "level": 2},
                    {
                        "type": "text",
                        "text": (
                            "左边是 Tina。点下面的按钮，她会查你的待复习词、"
                            "逐词考你，并按你的回答更新下次复习时间。\n"
                            "生词保存需要登录：登录后写入插件数据并跨端同步；"
                            "未登录时 Tina 会先提示你登录。"
                        ),
                    },
                    {
                        "type": "stat",
                        "source": {"route": "/stats", "method": "GET"},
                        "value_path": "total",
                        "label": "总词数",
                    },
                    {
                        "type": "list",
                        "source": {
                            "route": "/words",
                            "method": "GET",
                            # 一次取 100 条（后端 MAX_PAGE_LIMIT=200）；渲染器最多显示
                            # 100 条，并用 total_path 如实提示「共 N 条，已显示前 M 条」。
                            "params": {"limit": "100"},
                            "items_path": "words",
                            "total_path": "total",
                        },
                        "empty": "还没有词，让 Tina 帮你加一个吧",
                        "item": {
                            "title": "word",
                            "subtitle": "meaning",
                            "badge": "phonetic",
                        },
                    },
                    {
                        "type": "button",
                        "label": "考考我今天该复习的单词",
                        "action": {
                            "type": "host",
                            "component": "tina.chat",
                            "method": "send",
                            "args": {
                                "text": "考考我今天该复习的单词",
                                "context": {"from": "wordbook"},
                            },
                        },
                    },
                    {
                        "type": "button",
                        "label": "帮我添加一个单词",
                        "action": {
                            "type": "host",
                            "component": "tina.chat",
                            "method": "send",
                            "args": {
                                "text": "帮我添加一个单词",
                                "context": {"from": "wordbook"},
                            },
                        },
                    },
                ],
            },
        },
        title="生词本",
        icon="book",
    )

    # ---- 4. 提示词片段：仅在 chat 的 system 追加规则 ----
    api.prompt("chat", "system", "append", PROMPT_RULE)

    # ---- 5. 技能：tools 只引用本插件工具（写短名，注册期解析成全名） ----
    api.skill(
        "单词讲解",
        "用例句和词根把一个生词讲透，可顺手加入生词本",
        instruction=(
            "用户问一个生词时，按这个顺序讲：\n"
            "1. 先给音标与词性，再给最常用的中文释义；\n"
            "2. 用词根/词缀或构词解释它为什么是这个意思；\n"
            "3. 给两个英文例句并翻译；\n"
            "4. 用户说要收藏时，调用 english_wordbook_add 加进生词本"
            "（word / meaning 必填，phonetic / example 可选）。"
        ),
        tools=["add"],
        icon="book",
    )
    api.skill(
        "背单词",
        "从待复习词里逐词提问，按你的回答更新下次复习时间",
        instruction=(
            "用户要背单词时：\n"
            "1. 先调用 english_wordbook_due 取待复习词（一次别超过 10 个）；\n"
            "2. 一次只问一个：给英文词，让用户说中文释义或造句；\n"
            "3. 用户回答后调用 english_wordbook_review 记录结果——\n"
            "   完全忘了用 again，勉强答对用 hard，轻松答对用 easy；\n"
            "4. 全部背完调用 english_wordbook_stats 汇报进度，"
            "并告诉用户明天/稍后还会考哪些词。"
        ),
        tools=["due", "review", "stats"],
        icon="repeat",
    )

    # ---- 6. 生命周期（只对**外部副本**有意义；内置形态走首次访问懒播种） ----
    def on_install(ctx: dict) -> None:
        """外部副本首次安装时播种示例词（内置插件不会触发 install 生命周期）。

        - ``first_install=False``（升级）直接跳过，避免空词本升级时莫名补示例词；
        - 数据/标记操作都在入口里做，未登录只 warning，不阻断安装。
        """
        if ctx.get("first_install") is False:
            api.log.info("生词本安装钩子：本次是升级，跳过示例词播种")
            return
        try:
            added = store.ensure_seeded(api)
        except AppError as exc:
            api.log.warning("生词本示例词未播种：%s", exc.message)
            return
        except Exception as exc:  # noqa: BLE001 - 生命周期钩子必须异常隔离
            api.log.error("生词本安装钩子异常：%s", exc)
            return
        api.log.info("生词本安装钩子完成：本次播种 %d 个示例词", added)

    def on_uninstall(_ctx: dict) -> None:
        """卸载前统计词条数（数据随后由宿主清理，不会保留）。

        内置插件不允许卸载，这个钩子只对搬成外部插件的副本生效；日志措辞必须
        与真实语义一致（``api/system.py`` 在钩子之后会删本地 + 云端数据）。
        """
        try:
            count = len(store.all_words(api))
        except AppError as exc:
            api.log.info("生词本卸载：未登录，跳过词数统计（%s）", exc.message)
            return
        except Exception as exc:  # noqa: BLE001 - 生命周期钩子必须异常隔离
            api.log.warning("生词本卸载钩子统计失败：%s", exc)
            return
        api.log.info("生词本卸载：%d 条词将在清理阶段由宿主删除（不会保留）", count)

    api.on_install(on_install)
    api.on_uninstall(on_uninstall)

    # ---- 7. 业务事件：只记日志，不做业务耦合（不按判题结果改生词数据） ----
    def on_answer_graded(payload: dict) -> None:
        """收到 ``answer.graded`` 只写插件日志，方便排障 / 演示事件订阅。"""
        api.log.info(
            "收到判题事件：question_id=%s status=%s（生词本不自动修改数据）",
            payload.get("question_id"),
            payload.get("status"),
        )

    api.on_event("answer.graded", on_answer_graded)
