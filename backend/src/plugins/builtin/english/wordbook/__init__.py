"""英语生词本：官方 reference 插件（数据 + 页面 + 技能 + 提示词 + 生命周期）。

这个插件不是一个"演示壳"，而是把 P2（``api.data``）、P3（``api.page`` / host
组件 / C2 动态数据绑定）、P4（``api.prompt`` / ``api.skill`` / 生命周期 /
业务事件）**拼成一个真实可用的小产品**，同时作为开发者照抄的范本。
逐行讲解见 ``docs/plugins/english-wordbook-plugin.md``。

用了哪些面（对照 ``plugins/api.py``）：

- ``api.data``（namespace ``words``）：用户级、跨端同步的生词卡；``record_id``
  是 ``NFC(word.casefold())`` 的 sha1 前 16 位，不同单词不会静默合并；
- ``api.data``（namespace ``session``）：复习会话状态（本轮取过哪些词，避免重复）；
- ``api.data``（namespace ``meta``，``seed``）：懒播种完成标记（随账号/词本同步）；
- ``api.tool``：``english_add / due / review / stats / session /
  remove / list / goal / reopen`` 共 9 个，Tina 直接调用，构成「取词 → 考我 →
  记录 → 推进」的每日学习闭环；``reopen`` 是「已掌握（毕业）」词的显式重学入口；
- ``api.route``：``GET /words``（status 过滤 + 游标分页 + total）、``GET /stats``
  （每日闭环统计），调试 / 页面动态数据用；
- ``api.page``：两个页面——``wordbook``（左栏嵌 Tina，右栏统计 + 全量词表 +
  考我/添加按钮 + 去「背单词」页）；``review``（左栏嵌 Tina，右栏今日新学/
  已掌握 + 待复习动态词表 + 开始背单词/查看进度按钮，专注背单词）。
  两页都用 C2 动态数据绑定（``stat`` / ``list``），每页动态组件 ≤ 3（框架硬上限）；
- ``api.prompt``：一条 ``chat/system/append`` 规则，告诉模型何时用这些工具；
- ``api.skill``：「单词讲解」「背单词」两个技能，``tools`` 引用本插件工具；
- ``api.state``：每日目标 / 每日新词上限（用户级、**设备级、不上云**）；
- ``api.on_install / on_uninstall``：安装/卸载生命周期（市场/本地安装时执行；
  **首次预装不跑 install 钩子**，见下）；
- ``api.on_event``：订阅 ``answer.graded``，只写插件日志，不做业务耦合。

**注册顺序很重要**：``@api.tool`` 注册的工具必须先于 ``api.skill(tools=[...])``，
否则注册期校验会报「引用的工具未在本插件注册」。另外 **``register()`` 里不要碰
``api.data`` / ``api.state``**（启动预加载时未登录会抛 401），数据操作全部放到工具 /
路由 / 生命周期钩子里，由它们各自做未登录降级。

**为什么示例词是「懒播种」而不是安装时播种**：这个包现在是**预装官方插件**
（``backend/official_plugins/english_wordbook/`` → 首次启动复制到
``storage/plugins/english_wordbook/``），预装只是复制代码 + 写官方台账，**不跑
``install`` 生命周期钩子**；只有用户从市场/本地真正「安装」（含升级）时才跑。
而且预加载时用户通常还没登录，``api.data`` 会抛 401。所以示例词放在真实入口
（``session`` / ``due`` / ``stats`` / ``list`` 工具、``GET /words`` / ``GET /stats``）
首次访问时补；完成标记放 **``api.data``（meta/seed，随账号同步）** 保证幂等，
``on_install`` 只对市场/本地安装路径有意义（预装/懒播种不依赖它）。

**导入约定**：本目录被动态加载成 ``zhishi_plugin_english_wordbook``（不是 ``src.*``
的一部分），所以包内只用相对导入；需要主程序异常时写
``from src.core.errors import AppError``，不要用 ``from ....core...``。

**为什么复习会话状态放 ``api.data``、每日目标放 ``api.state``**：会话状态需要
「正在学哪几个词」跨端可继续，放 data；每日新词上限是**本设备**的节奏设置，
放 state（不上云），并且每次会话都用「今天的 UTC 日 + 卡片当前状态」重算配额，
不依赖某台设备的写入时序（避免跨端时序耦合）。「今日新学」与配额都以卡片上的
``introduced_at`` / ``first_review_at`` 为单一事实来源（stats 与会话同账）。
"""

from __future__ import annotations

from src.core.errors import AppError

from . import review_routes, routes, store, tools

PLUGIN = {
    "id": "english_wordbook",
    "name": "英语生词本",
    "description": (
        "生词本 + 每日学习闭环：api.data 数据、复习会话、Tina 工具、声明式页面、"
        "技能、提示词、生命周期全覆盖的官方参考插件"
    ),
    "default_enabled": True,
}

#: 示例词（真正的播种在 ``store.ensure_seeded``；这里只做对外可读的引用）。
SEED_WORDS: tuple[dict, ...] = store.SAMPLE_WORDS

#: 提示词片段：只写「什么时候用工具」的规则（≤200 字），不写具体词。
PROMPT_RULE = (
    "用户提到背单词、复习、生词本，或问「今天该复习什么」时：先用 "
    "english_session 取下一个该学的词（待复习优先、其次新词），"
    "回答后用 english_review 记录评分；浏览/删除词用 "
    "english_list / english_remove。"
    "释义和例句只能来自工具返回的词卡，不要编造生词本里没有的词。"
)


def register(api) -> None:
    """把生词本的全部能力注册到宿主（只注册，不读写数据）。"""

    # ---- 1. 路由：GET /words（status 过滤 + 分页）、GET /stats ----
    for path, handler, methods in routes.build_routes(api):
        api.route(path, handler, methods=methods)

    # ---- 1b. 内置词表翻卡：/decks、/review/next、/review/grade ----
    for path, handler, methods in review_routes.build_routes(api):
        api.route(path, handler, methods=methods)

    # ---- 2. 工具：必须早于 api.skill(tools=[...]) ----
    for tool_fn in tools.build_tools(api):
        api.tool(tool_fn)

    # ---- 3. 声明式页面 ----
    # 右栏的 stat / list 是 **C2 动态数据组件**：声明 source 指向本插件自己的
    # GET /stats、GET /words，由前端同源拉取后渲染（插件不写任何前端代码）。
    # 未登录时接口 401 → 前端显示错误态/重试；页面声明本身不依赖登录态。
    # **框架硬上限：每页最多 3 个动态组件、1 个 host 节点**，所以 wordbook 页放
    # 「总词数 + 待复习」两个 stat 和一个全量词表，今日新学/已掌握与「待复习词表」
    # 放在 review 页（3 个动态组件）。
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
                            "左边是 Tina。点下面的按钮，她会用复习会话挑一个词考你，"
                            "并按你的回答更新下次复习时间；同一轮考过的词不会重复出现。\n"
                            "生词保存需要登录：登录后写入插件数据并跨端同步；"
                            "未登录时 Tina 会先提示你登录。\n"
                            "已掌握的词默认毕业、不再自动出现；想重学让 Tina 用 "
                            "english_reopen。\n"
                            "想看「今日新学 / 已掌握 / 待复习词表」，去下面的「背单词」页。"
                            "统计与每日额度按 UTC 日界（北京时间早上 8 点换日）。"
                        ),
                    },
                    {
                        "type": "stat",
                        "source": {"route": "/stats", "method": "GET"},
                        "value_path": "total",
                        "label": "总词数",
                    },
                    {
                        "type": "stat",
                        "source": {"route": "/stats", "method": "GET"},
                        "value_path": "due_today",
                        "label": "待复习",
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
                            "dict": True,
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
                    {
                        "type": "link",
                        "label": "去「背单词」页（今日新学 / 已掌握）",
                        "href": "/plugins/english/page/review",
                    },
                ],
            },
        },
        title="生词本",
        icon="book",
    )

    api.page(
        "review",
        {
            "type": "split",
            "ratio": 0.46,
            "left": {
                "type": "host",
                "component": "tina.chat",
                "props": {
                    "compact": True,
                    "title": "Tina · 背单词",
                    "placeholder": "开始背单词，让 Tina 一个词一个词考你…",
                    "context": {"from": "review"},
                },
            },
            "right": {
                "type": "grid",
                "columns": 1,
                "children": [
                    {"type": "heading", "text": "背单词", "level": 2},
                    {
                        "type": "text",
                        "text": (
                            "专注模式：Tina 用复习会话「待复习优先、其次新词」逐词考你，"
                            "回答后自动安排下次复习时间；跨天或一轮取完会自动开始新一轮。\n"
                            "每天默认最多介绍 5 个新词（可在对话里让 Tina 用 "
                            "english_goal 调整；每日设置是「本设备」的），"
                            "已介绍未复习的新词也计入额度。\n"
                            "已掌握的词默认毕业、不再自动出现；想重学让 Tina 用 "
                            "english_reopen 重新排入。\n"
                            "统计与每日额度按 UTC 日界（北京时间早上 8 点换日）；"
                            "未登录时这里会显示错误提示和重试，登录后就能看到你的进度。"
                        ),
                    },
                    {
                        "type": "stat",
                        "source": {"route": "/stats", "method": "GET"},
                        "value_path": "new_today",
                        "label": "今日新学",
                    },
                    {
                        "type": "stat",
                        "source": {"route": "/stats", "method": "GET"},
                        "value_path": "mastered_today",
                        "label": "已掌握",
                    },
                    {
                        "type": "list",
                        "source": {
                            "route": "/words",
                            "method": "GET",
                            "params": {"status": "due", "limit": "100"},
                            "items_path": "words",
                            "total_path": "total",
                        },
                        "empty": "今天没有待复习的词，让 Tina 介绍几个新词吧",
                        "item": {
                            "title": "word",
                            "subtitle": "meaning",
                            "badge": "phonetic",
                            "dict": True,
                        },
                    },
                    {
                        "type": "button",
                        "label": "开始背单词",
                        "action": {
                            "type": "host",
                            "component": "tina.chat",
                            "method": "send",
                            "args": {
                                "text": (
                                    "开始背单词（新的一轮），用 "
                                    "english_session(reset=true) 一次只问我一个词"
                                ),
                                "context": {"from": "review"},
                            },
                        },
                    },
                    {
                        "type": "button",
                        "label": "查看今日进度",
                        "action": {
                            "type": "host",
                            "component": "tina.chat",
                            "method": "send",
                            "args": {
                                "text": "看看我今天的学习进度和待复习的词",
                                "context": {"from": "review"},
                            },
                        },
                    },
                    {
                        "type": "link",
                        "label": "回生词本",
                        "href": "/plugins/english/page/wordbook",
                    },
                ],
            },
        },
        title="背单词",
        icon="repeat",
        nav="learning",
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
            "4. 用户说要收藏时，调用 english_add 加进生词本"
            "（word / meaning 必填，phonetic / example 可选）。"
        ),
        tools=["add"],
        icon="book",
    )
    api.skill(
        "背单词",
        "用复习会话逐词提问，按你的回答更新下次复习时间",
        instruction=(
            "用户要背单词时：\n"
            "1. 先调用 english_session 取下一个该学的词（待复习优先、"
            "其次新词；一次只取一个，记录过 review 后再取下一个）；\n"
            "2. 一次只问一个：给英文词，让用户说中文释义或造句；\n"
            "3. 用户回答后调用 english_review 记录结果——\n"
            "   完全忘了用 again，勉强答对用 hard，轻松答对用 easy；\n"
            "4. 用户想浏览词表用 english_list，想看进度用 "
            "english_stats；\n"
            "5. 会话取完时 english_session 会说明；用户要再来一轮，"
            "让它调用 english_session(reset=true)；\n"
            "6. 已掌握（毕业）的词不会再自动出现；用户想重学某个已掌握的词，"
            "调用 english_reopen。"
        ),
        tools=["session", "review", "list", "stats", "reopen"],
        icon="repeat",
    )

    # ---- 6. 生命周期（市场/本地安装时执行；预装只复制代码，懒播种兜底） ----
    def on_install(ctx: dict) -> None:
        """从市场/本地安装时播种示例词（预装不跑 install 钩子，靠懒播种兜底）。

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

        预装官方插件不允许卸载（只能停用），所以这个钩子实际只在市场/本地安装的
        副本上执行；日志措辞必须与真实语义一致（``api/system.py`` 在钩子之后会删
        本地 + 云端数据）。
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

