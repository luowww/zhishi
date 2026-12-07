# 英语生词本插件：官方 reference 实现与照抄指南

> 代码：`backend/src/plugins/builtin/english_wordbook/`
> 测试：`backend/tests/test_plugin_english_wordbook.py`（40 个用例，含真实登录态/HTTP 层）
> 审计与修复状态：`docs/review-english-wordbook-adversarial.md` §9
> 定位：把 **P2 数据（A1）**、**P3 页面（C2）**、**P4 技能/提示词/生命周期/事件**
> 拼成一个**真实可用的小产品**，同时作为开发者第一份可以照抄的完整插件。
>
> 相关文档：[plugin-developer-guide.md](./plugin-developer-guide.md)、
> [plugin-c2-page-api.md](./plugin-c2-page-api.md)、
> [plugin-prompt-skill-api.md](./plugin-prompt-skill-api.md)、
> [plugin-extension-design.md](./plugin-extension-design.md)（A1/C2/D2/F10）。

## 0. 一句话

做了个「英语生词本」：Tina 能帮你**加词、按遗忘曲线考你、记复习结果**；设置页里
有一个**左栏嵌 Tina、右栏两个按钮**的页面；数据走 `api.data`（用户级、跨端同步）；
**首次访问真实入口时懒播种 3 个示例词**（`api.state` 标记幂等）；卸载日志如实说明
数据会被清理。它不依赖任何前端代码、不联网、不碰主库——**所有能力都在插件的
`register(api)` 里声明**。

## 1. 文件结构

```
backend/src/plugins/builtin/english_wordbook/
├─ __init__.py     # PLUGIN 元数据 + register(api)：注册所有面 + 生命周期/事件
├─ plugin.json     # 清单（version / official / permissions），设置页与外部插件同一套信息
├─ store.py        # 数据层：api.data 读写、SRS、全量统计、懒播种、record_id
├─ tools.py        # 给 Tina 的 4 个工具（build_tools(api) 闭包；due/stats 是懒播种入口）
└─ routes.py       # GET /words、GET /stats（build_routes(api)；同样是懒播种入口）
```

注册到内置清单只有一行：

```python
# backend/src/plugins/builtin/__init__.py
BUILTIN_PLUGINS: tuple[str, ...] = ("english", "english_wordbook")
```

> **为什么 id 用下划线 `english_wordbook`**：内置插件的目录名就是 Python 包名，
> 且 `api.tool` 的工具名规则是 `<plugin_id>_<函数名>`。设计文档里写的
> `english-wordbook`（连字符）会让工具名变成 `english-wordbook_add`，与
> `english_wordbook_add` 的契约不一致；所以内置版统一用下划线。

## 2. 用到了哪些 API

| API | 用在哪 | 说明 |
|---|---|---|
| `api.data` | `store.py` | namespace `words`，每条一个单词；用户级、跨端同步（A1/M5） |
| `api.state` | `store.py` | 懒播种标记（用户级、设备级、不上云），保证只播一次 |
| `api.tool` | `tools.py` | 4 个工具：`english_wordbook_add / due / review / stats` |
| `api.route` | `routes.py` | `GET /words`（limit/cursor 分页）、`GET /stats` |
| `api.page` | `__init__.py` | 页面 `wordbook`：`split` + `host: tina.chat` + 两个 host 动作按钮 |
| `api.prompt` | `__init__.py` | 一条 `chat / system / append` 规则（143 字，≤200） |
| `api.skill` | `__init__.py` | 两个技能：`单词讲解`、`背单词`，`tools` 引用本插件工具 |
| `api.on_install` | `__init__.py` | **只对搬成外部插件的副本**有意义：首次安装懒播种（升级跳过） |
| `api.on_uninstall` | `__init__.py` | 外部副本卸载前统计词数；日志如实写「将被宿主删除」 |
| `api.on_event` | `__init__.py` | 订阅 `answer.graded`，**只写插件日志**（不做业务耦合） |
| `api.log` | 工具/生命周期/事件 | 写插件日志（`GET /system/plugins/{id}/logs` 可查） |

权限（`plugin.json`）：`plugin_data`、`ui_page`、`host_ui`、`prompt`、`skill`、`events`。
内置插件由 registry 注入 `ALL_PERMISSIONS`，写清单是为了**给要拆成外部插件的开发者
做示范**：外部插件少声明一个就会在注册/调用时被拒绝。

### 2.1 为什么示例词是「懒播种」而不是安装时播种

内置插件由 `registry._load_builtin()` 在启动/首次访问时**直接 `register(api)`**，
**不会**调用 `run_lifecycle("install")`；内置插件又**不允许卸载**。也就是说：

- `on_install` 在内置形态下**永远不会执行**（不能把播种写在这里）；
- `on_uninstall` 只对「把这个插件搬成外部插件」的副本才会触发。

所以示例词放在**真实入口**首次访问时补：`english_wordbook_due` / `stats` 工具、
`GET /words` / `GET /stats`、以及外部副本的 `install` 钩子，统一调
`store.ensure_seeded(api)`：

1. 已登录（`api.state` 可读）且 `api.state["seed"]` 已 `done` → 跳过；
2. 词本非空且**不是播种中断** → 只写标记（`seeded=0`），不塞示例词，也不影响用户已有数据；
3. 词本为空 / 上次播种中断（标记 `seeding=True`）→ 先写 `seeding` 标记，再逐词
   补播（只补缺的示例词，不覆盖已有词），**全部成功后**才写 `done`。

标记放 `api.state`（按账号隔离、不上云）：换账号各自独立；用户清空词本后也不会被
再次塞示例词。未登录时 `api.state` 抛 401，入口会**吞掉**这个异常继续按正常流程
返回「请先登录」的可读错误。若播种**中途失败**（磁盘/权限/异常），不会留下「半套
示例词 + done 标记」的死状态：下次访问会看到 `seeding=True` 并重试补齐，补完才写
`done`（测试 `test_lazy_seed_retries_after_partial_failure` 模拟了中途写失败）。

## 3. 数据契约（`api.data`，namespace `words`）

每条记录：

```json
{
  "word": "abandon",
  "meaning": "放弃；抛弃",
  "phonetic": "/əˈbændən/",
  "example": "Never abandon your dreams.",
  "added_at": "2026-12-07T06:00:00+00:00",
  "ease": 2.5,
  "due_at": "2026-12-06T06:00:00+00:00",
  "reviews": 0,
  "last_result": ""
}
```

- **`record_id` = `sha1(NFC(word.casefold())).hexdigest()[:16]`**（16 位十六进制）。
  为什么不用「标点折叠成下划线」当主键：`café`/`cafè`、`C++`/`c` 会折叠成同一个
  key，后加的覆盖前者并继承旧词复习进度（静默丢词）。hash 方案保证不同单词不同
  key；大小写与 Unicode 组合形式（NFC）仍按同一个词合并。`word` 字段保留原文展示。
- 因此 `GET /words` 按 `record_id` 升序，**不是字母序**；需要字典序请客户端自行排序。
- **`phonetic` / `example` 可选**；覆盖添加时只更新新填的字段，**复习进度一律保留**
  （否则改个释义就把背词记录清零）。
- `added_at` / `due_at` 是 ISO8601 UTC 字符串，跨端同步和前端解析都简单。
- `ease` 是 SM-2 的难度因子（1.3~3.0）；本轮用最简实现：

| rating | 下次 `due_at` | `ease` 变化 | 语义 |
|---|---|---|---|
| `again` | now + 10 分钟 | −0.2 | 忘了 |
| `hard` | now + 1 天 | −0.05 | 勉强答对 |
| `easy` | now + 3 天 | +0.1 | 轻松答对 |

- `stats` 的语义：`total` 词条数（**全量扫描，不截断 500 条**）；
  `due_today` 是历史命名的兼容字段，实际是「`due_at <= now` 的**所有待复习**数」
  （含逾期，不限自然日），工具/文档统一叫「待复习」；
  `learned_today` = `added_at` 落在 **UTC 当天**的新学词数（与
  `services/tracking.py` / `services/analytics.py` 的「今天」口径一致）。
  `due_at`/`added_at` 坏数据按防御式处理：坏 `due_at` 与 `due_words` 同口径算到期，
  坏 `added_at` 不计入今天，不抛异常。
- **写数据只发生在工具 / 路由 / 生命周期里**。`register()` 里绝不能调 `api.data`：
  插件在启动预加载或未登录时就注册，`api.data` 会抛 401，整包会加载失败。
- 升级说明：record_id 从旧的「归一化字符串」改成 hash 后，旧版写下的记录在
  `/words` / `due` / `stats` 里仍然**可见**（按旧 key 存着），但用 hash key 直接查
  会 miss。`review` / `add` / `get_word` 在 hash 未命中时会按旧 key（快速路径）或
  `word` 字段（全量扫描兜底）找回同名单词，**迁移写回 hash key 并删旧 key**（幂等，
  保留复习进度）；迁移后只剩一条记录。首轮命中时会写一条插件日志「迁移旧记录」。

## 4. 工具（`api.tool`）

工具名 = `<plugin_id>_<函数名>`，即：

| 工具 | 参数 | 行为 |
|---|---|---|
| `english_wordbook_add` | `word, meaning, phonetic="", example=""` | 新增/覆盖；返回词卡文本 |
| `english_wordbook_due` | `limit=10` | 按 `due_at` 从早到晚返回到期的词（**入口，会懒播种**） |
| `english_wordbook_review` | `word, rating` | 记录复习（again/hard/easy），推进 `due_at` |
| `english_wordbook_stats` | 无 | 「共 N 个词，待复习 N 个，今天新学 N 个」（**入口，会懒播种**） |

实现要点（照抄时最容易踩的坑）：

1. **工具函数放在没有 `from __future__ import annotations` 的模块里**
   （`tools.py`）。Tina 用 `inspect` 读真实类型生成 JSON Schema，字符串注解会被当成
   object。函数参数不要放 `api`，用 `build_tools(api)` 闭包捕获句柄。
2. **工具返回纯文本，失败返回可读中文**（`添加失败：请先给一个英文单词。`）。
   不抛未处理异常——模型看到错误文本可以自己纠正；结构化 JSON 给路由用。
3. **未登录必须优雅降级**：`api.data` 抛 `AppError(401, PLUGIN_DATA_NOT_LOGGED_IN)`，
   工具 `except AppError` 后返回「……需要先登录」。内置插件虽然全权限，但这一点
   必须测（见 §8）。

## 5. 页面（`api.page`）：左 Tina、右按钮

```python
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
                {"type": "text", "text": "左边是 Tina。点按钮让她查待复习词、逐词考你……"},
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
```

要点：

- `host` 节点/动作需要 `host_ui` 权限 + 内置或 `verified/official` 信任；**每页最多
  1 个 host 节点**（多个会抢同一个面板句柄/建多个会话）。
- `button.action.type = "host"` 时 **`args.text` 必填**；`args.context` 是扁平标量
  对象（键 `[a-z][a-z0-9_]{0,31}`，本插件用 `{"from": "wordbook"}`）。前端会把它和
  页面级 `props.context` 合并成聊天的 `plugin_context`，只注入**本轮** system prompt。
- 页面**不做动态数据绑定**：数据通过 Tina 的工具、或 `GET /words` / `GET /stats` 查。
  页面文案明确写了「登录后保存并跨端同步；未登录时 Tina 会先提示登录」，避免
  「未登录也能先存」的误解。
- 页面在注册阶段就被严格校验（组件/属性白名单、长度、按钮 action、文本安全），
  非法声明会 `AppError(PLUGIN_PAGE_INVALID)`，插件加载失败并写日志。

## 6. 技能与提示词

```python
api.prompt(
    "chat", "system", "append",
    "用户提到背单词、复习、生词本……先用 english_wordbook_due 查待复习词……",
)

api.skill(
    "单词讲解",
    "用例句和词根把一个生词讲透，可顺手加入生词本",
    instruction="……必要时调用 english_wordbook_add。",
    tools=["add"],          # 短名会解析成 english_wordbook_add
    icon="book",
)
api.skill(
    "背单词",
    "从待复习词里逐词提问，按你的回答更新下次复习时间",
    instruction="……用户回答后调用 english_wordbook_review……",
    tools=["due", "review", "stats"],
    icon="repeat",
)
```

- **工具必须先 `api.tool` 注册，技能才能引用**（注册期按 `tools_names` 校验）。
- 技能 `name`（≤32）/`description`（≤80）**必填、单行**；`instruction` ≤4KB、允许多行。
- 技能 `tools` 只是**声明/展示**，不收敛本轮工具集；所以 instruction 里要写**全名**
  （`english_wordbook_review`），模型才知道要调哪个。
- 提示词规则 ≤200 字、不写具体词；片段正文由宿主统一转义后以「先声明是数据、再
  单行 JSON」的块注入，插件文本伪造不了 `##` 小节。
- ⚠️ **内置插件的全局副作用**：声明了 `api.prompt` 片段 / `api.skill` 的插件会出现在
  **所有**聊天与技能列表里（P4 设计如此）。断言「全局列表精确等于某插件内容」的
  测试要按 `plugin_id` 过滤后再断言（审计报告 P2-3/§5 的记录）。

## 7. 生命周期与业务事件

```python
def on_install(ctx):
    if ctx.get("first_install") is False:
        api.log.info("生词本安装钩子：本次是升级，跳过示例词播种")
        return
    added = store.ensure_seeded(api)          # 与懒播种同一套幂等逻辑
    api.log.info("生词本安装钩子完成：本次播种 %d 个示例词" % added)

def on_uninstall(_ctx):
    count = len(store.all_words(api))
    # 数据随后由宿主清理，**不会保留**（措辞必须与 api/system.py 的真实语义一致）
    api.log.info("生词本卸载：%d 条词将在清理阶段由宿主删除（不会保留）", count)

api.on_install(on_install)
api.on_uninstall(on_uninstall)

api.on_event("answer.graded", lambda payload: api.log.info(
    "收到判题事件：question_id=%s status=%s（生词本不自动修改数据）",
    payload.get("question_id"), payload.get("status"),
))
```

- **内置插件不会触发 install/uninstall**（启动不走 install，且内置不可卸载）；这两个
  钩子只在把插件搬成外部副本时生效。示例词生产路径是 §2.1 的懒播种。
- `install` 在**安装成功且 reload 之后**执行；`uninstall` 在**删除代码/数据之前**执行
  （所以钩子里还能读 `api.data`），钩子返回后宿主才清理；`first_install=False` 表示
  升级，本插件跳过播种，避免「空词本升级时莫名补 3 个示例词」。
- 单钩子 5s 超时、总预算 10s、异常隔离；**失败也继续清理**，回执 `lifecycle` 如实返回。
- `api.on_event` 是**只通知**的异步业务事件（需要 `events` 权限）：只派发给已加载、
  声明了权限的插件，单 handler 5s 超时/异常隔离。事件 handler 在后台线程执行，
  `api.data` 取的是**执行时**的当前账号——跨账号场景要自己用业务 id 幂等。
- 本插件**故意不做业务耦合**：收到 `answer.graded` 只记日志，不按判题结果自动改词。

## 8. 路由与未登录契约

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/plugins/english_wordbook/words?limit=&cursor=` | 分页（单页 1–200），返回 `{ok, words, count, next_cursor}` |
| GET | `/api/v1/plugins/english_wordbook/stats` | `{ok, total, due_today, learned_today}` |

**未登录的真实契约是 HTTP 401**：`/api/v1/*` 由 `main.py` 的 `_auth_guard` 中间件
在路由之前拦截，未登录返回 `{"detail": "未登录"}`，根本到不了插件 handler。
`routes.py` 里的 `{ok: false, error, code}` 兜底只在**进程内直接调用 handler**
（测试/调试）时可见——不要把它当接口契约。

## 9. 测试覆盖了什么

`backend/tests/test_plugin_english_wordbook.py`（40 个用例，全部用 conftest 的临时
SQLite；登录态用**真实 `switch_user`**，不 monkeypatch）：

| 分组 | 覆盖点 |
|---|---|
| 加载/清单 | 在 `BUILTIN_PLUGINS` 中、`plugin.json` 与 `PLUGIN` 一致、builtin 全权限/信任、registry `status` 里有页面/技能/片段 |
| 页面 | split + host、每页 1 个 host、右栏恰好 2 个按钮、host 动作 `args.text`/`context` 正确、`host_ui_allowed` |
| 技能/提示词 | name/description 必填单行、tools 解析为本插件全名、prompt 是 chat/system/append 且 ≤200 字、注入进 system prompt |
| **懒播种（P1-1）** | `due`/`stats`/`GET /words` 首次访问播种 3 词、`api.state` 标记、词本非空不播种、清空后不复活、未登录不播种不抛异常、**中途失败后按 seeding 标记重试补齐** |
| **全量（P1-2）** | 600 词：`all_words`/`stats`/`due`/`GET /words` 同口径，分页无重复无遗漏、>500 不再丢词 |
| **record_id（P2-1/N1）** | `café`/`cafè`、`C++`/`c` 互不覆盖；大小写/NFC 组合变体按同一个词合并；旧 key 记录在 `review`/`add` 时迁移成 hash key（保留进度、删旧 key、幂等） |
| 工具 | add 新建/覆盖保留进度、非法输入、due 只返回到期且 limit 生效、review 三种评分的间隔与 ease、stats 三个数、未登录返回「登录」错误 |
| **时区（P2-4）** | 固定 UTC 时钟：UTC 昨天 23:30 / 今天 00:10(Z) / naive 今天 00:20 / 坏时间戳的 `learned_today`；坏 `due_at` 与 due 同口径 |
| **真实账号（P2-5）** | `switch_user` 后数据落账号库（匿名库无此条）；账号 A/B 互不可见 |
| 路由 | handler 分页/统计、可 JSON 序列化；进程内未登录兜底；**HTTP 层**未登录 401、登录后 200+懒播种、`limit=abc`→422 |
| 生命周期 | install 首次播种/升级跳过；**卸载日志与真实清理一致**（调用 `_purge_plugin_local_data` 后数据为空） |
| 事件 | `answer.graded` 监听注册、直接调用只写日志、真实总线 `events.emit_async` 能派发 |

跑：

```bash
cd backend && python -m pytest tests -q -p no:cacheprovider
```

## 10. 开发者照抄清单

1. **建目录**：`backend/src/plugins/builtin/<你的id>/`（id 用下划线，目录名=包名）。
2. **写 `plugin.json`**：`id/name/version/api_version/entry/official/permissions`；
   内置插件由 registry 合并进 `PLUGIN` 元数据（代码里的 `PLUGIN` 优先）。
3. **`__init__.py` 只做注册**：`PLUGIN = {...}` + `def register(api)`；
   路由/工具/页面/技能/提示词/生命周期/事件都在这里登记，**不碰 `api.data`**。
4. **数据逻辑放 `store.py`**：函数接收 `api` 句柄，自己决定未登录怎么降级；
   工具/路由层层 `except AppError` 转中文文案。
5. **有示例数据就做懒播种**：内置插件不会触发 `install`；在真实入口调
   `ensure_seeded()`，用 `api.state` 标记幂等。别把播种只写在 `on_install` 里。
6. **主键要稳**：别用「标点折叠/截断」当 record_id；用 hash（本插件用
   `sha1(NFC(casefold(word)))[:16]`）或明确拒绝会产生歧义的输入。
7. **工具模块不要写 `from __future__ import annotations`**；`api.tool` 先于 `api.skill`。
8. **页面先用内置组件拼**：`heading/text/card/list/button/link/grid/divider/host/split`；
   要嵌 Tina 就 `host tina.chat`，按钮交给 Tina 用 `{"type":"host",...,"args":{"text":...}}`。
9. **口径与真实语义一致**：日志不要写「保留数据」而实际会删；接口未登录契约按
   HTTP 中间件的真实行为写（401，不是 handler 的 fallback）。
10. **登记 `BUILTIN_PLUGINS`**，在 `config.yml.example` 里按需加开关示例（本插件默认启用）。
11. **写测试**：加载/权限、空数据、未登录、工具行为、页面 action、懒播种/生命周期、
    >500 全量、record_id 冲突、真实 `switch_user`、HTTP 401/422。参考
    `test_plugin_data_store.py` 的临时库写法，**不要**只 monkeypatch
    `current_user_key`（那只骗过门禁，`SessionLocal` 仍写匿名库）。
12. **跑全量回归**：`cd backend && python -m pytest tests -q -p no:cacheprovider`。

## 11. 未实现项 / 已知边界

- **不是完整 SM-2**：间隔固定（10min/1d/3d），`ease` 只做线性加减；真正的
  `interval = interval * ease`、`again` 重置等留待后续增强（M8 完整版）。
- **`learned_today` 是 UTC 日界**：与 tracking/analytics 一致；如果产品以后要按用户
  本地时区展示「今天」，需要账号/浏览器上报时区，属于后续协议改动。
- **`due_today` 字段名是历史兼容名**：实际是「所有待复习」（含逾期）；消费方不要按
  「自然日到期」理解。改字段名会破坏 task-5 契约，本轮只改文档。
- **record_id 改为 hash 的升级兼容**：旧 key 记录在 `/words`/due/stats 可见，
  `review`/`add` 命中时迁移（见 §3 升级说明）；没有迁移的旧记录仍会以旧 key 存在，
  但正常使用（review/add）会把它们逐步收敛成 hash key。
- **casefold 的已知边界**：`casefold()` 会做与语言相关的折叠，例如德语
  `Straße` 与 `Strasse` 会被视为**同一个词**（`ß` → `ss`），土耳其语 `İ` 也会展开
  成 `i` + 组合点。当前选择「跨端/大小写稳定优先」，不为这类语言差异改行为；如果
  以后要支持按语言精确区分，需要把 locale 纳入 record_id 规则。
- **标点/空格变体不再自动去重**：`hello!` 与 `hello`、`give up` 与 `give_up` 现在是
  两个词（hash 不同）；大小写与 NFC 组合形式仍合并。这是为了避免「不同词被合并」。
- **页面动态数据在打开时拉取一次**：词表/统计不是实时推送；数据也可通过 Tina 工具和
  `GET /words`、`GET /stats` 查。要表格/图表得等 C2 的 `table/form/chart` 组件。
- **没有删除/清空工具**：`api.data.delete` 还没接成工具；本插件只做加/查/复习/统计。
- **跨端同步依赖 A1/M5**（`plugin_data_outbox` + zhixu 接口）：本插件只负责
  `api.data` 读写，同步由框架层完成；断网/冲突策略见
  [plugin-a1-contract.md](./plugin-a1-contract.md)。
- **事件只记日志**：没有按判题结果自动改词（刻意不做业务耦合）；事件 handler 的
  「执行时账号」边界见 §7。
- **Tina→插件反向事件**（页面级事件总线）仍未实现：按钮只能单向给 Tina 发消息，
  Tina 不能主动刷新插件页面（C6/设计文档未实现项）。
- **卸载钩子只记日志**：数据清理由宿主 `_purge_plugin_local_data` 在钩子之后执行；
  测试用真实清理函数验证「日志说的删除真的会发生」。
