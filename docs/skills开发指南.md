# skills 开发指南

> **先说结论**：**skill 机制已经实现**（`backend/src/plugins/skills.py`）。
> 一份 `SKILL.md`（frontmatter + 正文）丢进 `storage/skills/<id>/` 就生效：
> **摘要**（name / description / when_to_use）进系统提示词，**正文**由模型调
> `use_skill(skill_id)` 按需取。插件也可以自带 skill（`<插件目录>/skills/`，跟着插件启停）。
> 本文分三部分：
> **① 今天就能用的**（第 2～3 节）——仓库里已有的 `docs/plugin-skills/` 教程体系，以及「用插件写一个 skill 形态的能力包」（skill 之前的唯一做法，仍然有效）；
> **② skill 机制实现说明**（第 4 节）——目录约定、`SKILL.md` 格式、两级加载、接口签名、怎么调试；
> **③ 调试与术语索引**（第 5～6 节）。
>
> 核对依据：`backend/src/plugins/skills.py`、`backend/src/plugins/registry.py`、
> `backend/src/api/system.py`、`backend/tests/test_skills.py`、`backend/skills/`。
> 凡引用都给 `文件:行号`（行号会漂，函数名不会）。

---

## 0. 一句话说清 "skill" 在知拾里现在指什么

| 出现位置 | 指什么 | 有代码吗 |
|---|---|---|
| `storage/skills/<id>/SKILL.md`、`backend/skills/<id>/SKILL.md` | **Agent Skill：一份 Markdown 说明书**，摘要进提示词、正文按需取 | ✅ `plugins/skills.py` |
| `<插件目录>/skills/<id>/SKILL.md` | 插件自带的 skill，**跟着插件启停** | ✅ 同上 |
| `docs/plugin-skills/*.md` | **4 篇照着抄的插件教程**（"skill" = 教程单元，不是运行时概念） | 是文档，不是代码 |
| `frontend/src/types/index.ts:120`、`docs/TEAM.md` | **学习域的知识点掌握度**（`SkillMastery` / `SkillNode` / KT 模型），与插件毫无关系 | 是前端/算法概念 |

所以本文第 2～3 节讲「教程形态的 skill」和「插件形态的 skill」，第 4 节讲「真正的 Agent Skill 怎么用」。

---

## 1. skills 和插件的区别

### 1.1 另一层含义：`docs/plugin-skills/` 里的 4 篇教程

`docs/plugin-skills/` 是**写给插件作者的 4 篇教程**，每篇一个可复制的完整例子（`docs/plugin-skills/README.md:5-10`）：

| # | 文件 | 教什么 | 用到的面 |
|---|---|---|---|
| 1 | `01-minimal-tool.md` | 最小可运行插件：1 个接口 + 1 个工具 + 1 段提示词 | `route` / `tool` / `prompt` |
| 2 | `02-extensions-renderer.md` | 让前端真的画出东西 | `hook` / `extensions` |
| 3 | `03-router-and-data.md` | 插件自己的 CRUD + 数据目录 | `route` / `data_dir` / `tool` |
| 4 | `04-workarounds.md` | 现在做不到的面怎么绕 | `route` / `tool` / 线程 / 读主库 |

**它们不参与任何运行时**：不会被后端扫描、不会被 Agent 读取、不占 `extensions` 键。
删掉整个目录，程序行为零变化。

### 1.2 两个层次的定位区别

skill 和插件是**两个层次**的东西（skill 已实现，见第 4 节）：

| 维度 | 插件（已实现） | skill（已实现） |
|---|---|---|
| 本质 | 一个 **Python 包**，注册面（route/tool/hook/prompt） | 一份 **Markdown 说明书**（`SKILL.md`） |
| 谁能写 | 会 Python 的人 | 会写文档的人（这是做 skill 的全部理由） |
| 加载方式 | 扫描 `storage/plugins/*/plugin.json`，动态 import | 扫描 `**/SKILL.md`，只读 frontmatter |
| 生效方式 | 注册到 `PluginAPI`（路由/工具/钩子/提示词） | 摘要注入系统提示词 + 正文由 `use_skill` 按需取 |
| 粒度 | 一个领域（英语、化学） | 一个任务/套路（"怎么讲一道题"、"怎么总结目录"） |
| 能不能跑代码 | 能（进程内，完全信任） | **不能**（纯文本），要跑代码就写插件 |
| 卸载风险 | 高（有代码） | 低（只有文本，删目录即失效） |

一句话：**插件是"给系统装一个器官"，skill 是"给模型贴一张操作卡"。**
skill 的卖点是**零代码、可审阅、可热插拔**——它不该变成"第二个插件系统"。

---

## 2. 今天怎么定义一个 skill（= 写一篇 `plugin-skills` 教程）

这是**已经存在且能用**的路径。格式在 `docs/plugin-skills/` 里有 4 个样板，抽取出来的模板：

### 2.1 文件命名与位置

```
docs/plugin-skills/
├── README.md                    # 目录：表格列出每个 skill + 用到的面
├── 01-minimal-tool.md           # NN-短横线小写英文.md
├── 02-extensions-renderer.md
├── 03-router-and-data.md
└── 04-workarounds.md
```

- 文件名：`NN-<kebab-case>.md`（两位数序号，便于排序）
- 一篇只讲**一件事**，且必须是**能跑通的完整代码**（不要伪代码）

### 2.2 必要章节（照 01～04 的结构）

| 章节 | 内容 | 为什么必要 |
|---|---|---|
| 一级标题 | `# Skill N：<一句用户视角的目标>` | README 表格要用 |
| **目标** / **用到的面** | 一段话 + 用到的 API 列表 + 代码依据 | 让人 5 秒判断要不要读 |
| `## 1. 目录结构` | 插件目录树 | 外部插件的硬约束：目录名 == `id`（`external.py:410-417`） |
| `## 2. plugin.json` | 完整清单 | 必填 5 字段（`external.py:74`） |
| `## 3. main.py` | **整份可复制** | 教程的价值就在这 |
| `## 4. 安装` | curl / 设置页两条路 | 见 `plugin-skills/README.md:55-105` |
| `## 5. 验证` | 每步都能定位问题的 3 步 | 见第 7 节 |
| `## 6. 限制` | 表格：限制 / 说明 / `文件:行号` | 这是最容易过期的部分，**写行号方便以后改** |

### 2.3 写作红线（从现有 4 篇里总结的）

1. **每个结论给 `文件:行号`**。现有 4 篇都这么做（例如 `01-minimal-tool.md:17` 引 `external.py:296-304`），
   好处是代码一改就能定位到哪些文档要同步。代价是**行号会漂**——所以引用时尽量引「函数名 + 行号」，别只引行号。
2. **别把"没有"当结论**。`plugin-skills/README.md:116,120-129` 与 `02:169`、`03:238`、`04:11-14` 现在都过期了
   （设置页已有、键已 7 个、事件已有）——详见 `docs/插件系统现状评估.md` 第 5 节 A 类。
   写「现在做不到」之前，**先去代码里确认**。
3. **示例必须能装**：目录名 = `id`、`PLUGIN["id"]` = 清单 `id`、工具模块**不加** `from __future__ import annotations`
   （`english/tools.py:3-6` 记过这个坑）。
4. **不要写「插件不碰前端」以外的界面方案**——插件确实改不了前端（`types/index.ts:336`）。

### 2.4 新增一篇的最小检查单

- [ ] 序号 / 文件名 / 一级标题符合 2.1
- [ ] 在 `README.md` 的表格里加一行（`README.md:5-10`）
- [ ] 示例代码整份可复制，且在 `backend/tests_plugins/<id>/` 里真装过一次
- [ ] 「限制」一节每条都有 `文件:行号`
- [ ] 全文 `grep` 一遍旧结论（"只有 4 个键"、"没有事件"、"设置页只显示内置"）

---

## 3. 用插件写一个「skill 形态的能力包」（skill 之前的做法，仍然有效）

**先看第 4 节**：纯文本的做法现在有 `SKILL.md` 了，一般不需要再写插件。
这一节保留的是「**必须跑代码**的 skill」——比如要查数据库、要调外部服务、
要往实体 `extensions` 里塞数据。这时写插件，把流程写进提示词、数据靠工具取。

下面这份是「skill 形态的插件」：把一套操作流程写进提示词，再配一个工具让模型能取到流程里的数据。
它和 `docs/plugin-skills/01-minimal-tool.md` 同构，但**只做 skill 该做的事**（提示词为主、工具为辅）。

> 结构照 `backend/tests_plugins/hello/`（已被 `tests_plugins/verify_external.py` 的 58 个断言覆盖过同类路径）。
> 本文示例**未实跑**（本工作区无 Python 依赖环境），但每个 API 都对着 `api.py:75-114` 核过签名。

### 3.1 目录

```
backend/tests_plugins/writing_check/
├── plugin.json
├── main.py
└── data/
    └── rubric.md          # 评分标准：skill 的"知识"，跟着代码走（升级会被替换）
```

### 3.2 `plugin.json`

```json
{
  "id": "writing_check",
  "name": "作文批改",
  "version": "0.1.0",
  "api_version": "1",
  "entry": "main.py",
  "description": "按固定评分标准批改英语作文，指出三处最该改的地方",
  "official": false,
  "author": "你自己",
  "features": ["按 rubric 逐项打分", "给出可执行的修改建议"],
  "permissions": [],
  "settings": [
    {
      "key": "strictness",
      "type": "select",
      "label": "批改严格度",
      "options": ["宽松", "标准", "严格"],
      "default": "标准"
    },
    {
      "key": "max_suggestions",
      "type": "number",
      "label": "最多几条建议",
      "default": 3
    }
  ]
}
```

`settings` 的合法 type 只有 `string / number / boolean / select`（`external.py:267`），
`select` 必须给 `options`（`:283-287`），否则**整个清单校验失败**、插件不会被加载。

> **id 用下划线，别用连字符**：`id` 同时是工具名前缀（`<plugin_id>_<fn>`），
> `writing-check_get_rubric` 这种名字里的 `-` 对模型不友好。连字符虽然合法（`external.py:70` 的
> `[a-z0-9_-]`），但没有好处——**目录名也必须跟着用下划线**（目录名必须等于 id，`:410-417`）。

### 3.3 `main.py`

```python
"""作文批改 skill（以插件形态落地）。

要点：
1. 这个"skill"的正文（评分标准 + 批改步骤）走 api.prompt_section —— 模型每次对话都看得到；
2. rubric 原文放在插件目录里，靠一个工具按需取（不塞进提示词，省 token）；
3. 不写 `from __future__ import annotations`：工具函数所在模块加了它，
   Tina 用 inspect.signature 读到的参数类型会变成字符串（english/tools.py:3-6）。
"""

from pathlib import Path

PLUGIN = {
    "id": "writing_check",
    "name": "作文批改",
    "description": "按固定评分标准批改英语作文，指出三处最该改的地方",
}

# 跟着代码发布的静态资源：用 __file__ 定位，升级时整体替换（api.data_dir 是用户数据，别混）
RUBRIC_PATH = Path(__file__).with_name("data") / "rubric.md"


def get_rubric() -> str:
    """取出作文评分标准的全文（分项 + 每档的分值描述）。

    用户问「按什么标准批改」「评分细则是什么」时调用；
    批改作文本身不需要调用它，直接用系统提示词里的标准。
    """
    try:
        return RUBRIC_PATH.read_text(encoding="utf-8")
    except OSError:
        return "评分标准文件缺失，请按「内容 40%、语言 40%、结构 20%」通用标准批改。"


def register(api) -> None:
    # ---- skill 的正文：写成"什么时候做什么"，不写"你是谁" ----
    strictness = api.config.get("strictness", "标准")
    limit = int(api.config.get("max_suggestions") or 3)
    api.prompt_section(
        "用户发来英语作文请你批改时：\n"
        "1. 先通读，用一句话说这篇作文想表达什么（证明你真的读了）；\n"
        "2. 按内容/语言/结构三项各给一个分数，并各举一个原文例子；\n"
        f"3. 最多只给 {limit} 条修改建议，按「改完收益最大」排序；\n"
        "4. 不要重写整篇作文，不要编造原文里没有的错误。\n"
        f"当前批改严格度：{strictness}（用户可在设置页改）。\n"
        "需要引用具体评分细则时调 get_rubric。"
    )

    # ---- skill 的"资料"：按需取，不占常驻上下文 ----
    api.tool(get_rubric)
```

### 3.4 安装与验证

```bash
# ① 登录（/api/v1/* 全都要登录，main.py:92-124）
curl -c cookies.txt -X POST http://127.0.0.1:8000/api/v1/auth/login \
  -H "Content-Type: application/json" -d '{"username":"admin","password":"你的密码"}'

# ② 按目录安装（相对路径以 backend/ 为基准，api/system.py:554-557）
curl -b cookies.txt -X POST http://127.0.0.1:8000/api/v1/system/plugins/install \
  -H "Content-Type: application/json" -d '{"path":"tests_plugins/writing_check"}'

# ③ 看它加载了没（enabled / tools / prompt / trust）
curl -b cookies.txt http://127.0.0.1:8000/api/v1/system/plugins \
  | python -c "import json,sys;d=json.load(sys.stdin);print([p for p in d['external'] if p['plugin_id']=='writing_check'])"
# 期望：enabled=True, tools=['writing_check_get_rubric'], prompt=True, trust='explicit',
#       settings=[两个字段]

# ④ 设置项生效
curl -b cookies.txt -X PUT http://127.0.0.1:8000/api/v1/system/plugins/writing_check/config \
  -H "Content-Type: application/json" -d '{"values":{"strictness":"严格","max_suggestions":2}}'
# 期望：{"ok":true, "values":{"strictness":"严格","max_suggestions":2.0}}
```

然后在聊天里发一段英文，说「帮我批改这篇作文」——模型应该按 4 步来，且只给 2 条建议（设置项生效）。
**建议条数变了 = 配置生效 = reload 通了**，这一条比看 status 更能证明整条链路活着。

### 3.5 这个"skill"实际能做什么 / 做不到什么

| | 说明 | 依据 |
|---|---|---|
| ✅ 让模型按固定流程做事 | `prompt_section` 每次聊天都进系统提示词 | `registry.py:prompt_section()`；`services/chat.py:_plugin_tools_section()` |
| ✅ 让用户调参数 | `settings` + `api.config` + 设置页表单 | `external.py:257-300`；`api.py:44-57` |
| ✅ 按需取长文档 | 注册一个工具 | `api.py:83-93` |
| ✅ 只在聊天里生效 | 工具默认只进聊天 Agent | `services/chat.py:367-380`；`agent_tools.py:10-17` |
| ⚠️ 只在"批改作文"时注入 | 提示词是**常驻**的。想按场景注入 → 用 skill 的 `when_to_use`（摘要常驻、正文按需），见第 4 节 | `skills.py` |
| ❌ 让模型自己"发现"有这个 skill | 插件侧仍是全量注入；skill 侧才有「摘要常驻 + 正文按需」两级加载 | 第 4 节 |
| ❌ 出题/讲题 Agent 用它 | 那些 Agent 没有 `plugin_tools` 插槽 | `prompt_section()` 只被 `chat.py` 消费 |
| ❌ 携带可执行脚本 | 插件能跑 Python，但那是插件不是 skill | 见 4.8 |

---

## 4. Agent Skill 机制（**已实现**）

> **实现落点**：`backend/src/plugins/skills.py`（加载器 + 提示词段落 + `use_skill` 工具）；
> 接线 `backend/src/plugins/registry.py`；只读接口 `backend/src/api/system.py`；
> 测试 `backend/tests/test_skills.py`（28 个用例）；示例 `backend/skills/`。
> 本节是**现状说明**，不是构想——每一条都能在代码里找到。行号会漂，函数名不会。

### 4.1 一句话与设计约束

一份 `SKILL.md`（frontmatter + 正文）丢进目录就生效：**摘要**进系统提示词，
**正文**由模型调 `use_skill(skill_id)` 按需取。**零代码**，会写文档的人就能加能力。

三条硬约束（决定了下面的所有设计）：

1. **提示词是常驻成本**。`services/chat.py` 的注释写过：系统提示词是 prompt 缓存的前缀，
   放会变的东西 = 每次全价重算。所以摘要必须**短且稳定**（按 `skill_id` 排序，不带时间戳）。
2. **不能全量注入正文**。`api.prompt_section` 是全量注入，10 个 skill 各 2KB 就是 20KB 常驻。
   所以必须**两级加载**。
3. **写歪了不会报错**。skill 是自然语言，模型照着做——一份写坏的 skill 能让 Tina 变得很怪。
   所以要有「看当前生效的全文」的只读入口，且解析失败要能被看见（`errors`）。

**非目标**：不做沙箱/权限（skill 是文本，没有代码执行）；不做「skill 带脚本」（要脚本就写插件）；
不做 skill 之间的依赖解析。

### 4.2 目录约定（三个来源，按优先级）

| 优先级 | 路径 | `source` | 谁写 | 生命周期 |
|---|---|---|---|---|
| 1 | `backend/skills/<skill_id>/SKILL.md` | `bundled` | 官方 / 示例 | 随程序发布；冻结后在只读资源目录（`core/paths.py:resource_dir()`），打包见 `packaging/zhishi-backend.spec`、`Dockerfile` |
| 2 | `<storage_dir>/skills/<skill_id>/SKILL.md` | `user` | 用户 / 教研 | 丢目录即生效，删目录 + `reload()` 即消失；**可覆盖同名 bundled**（改内置行为不用改代码） |
| 3 | `<storage_dir>/plugins/<plugin_id>/skills/<skill_id>/SKILL.md` | `plugin` | 插件作者 | **跟着插件启停**：插件停用 → 它的目录压根不传进加载器 |

- `skill_id` = 目录名（或文件名）。规则见 `skills.py` 的 `_ID_RE`：**不能含空格、`/`、`\`、`:`、反引号、引号，≤64 字符**。
  中文可以（`讲解一道题`），但**建议用英文小写下划线**（`explain_question`）——它是工具参数，模型拼错就取不到。
- 也认平铺写法 `skills/<skill_id>.md`；`README.md` / `index.md` 跳过（目录说明不是 skill）。
- 插件自带的 skill 撞名 → 让位给已有那个（用户版 > 插件版），并在 `errors` 里记一条。
  插件 vs 插件撞名同理，先扫到的赢（按 plugin_id 排序，顺序确定）。
- 内置插件（`backend/src/plugins/builtin/<id>/`）目录下的 `skills/` **不扫**——它只剩英语插件，
  迁移时一起处理；外部插件、用户目录、bundled 三处够用。

### 4.3 `SKILL.md` 格式

```markdown
---
name: 讲解一道题
description: 按「考点 → 思路 → 步骤 → 易错点」四段讲一道题，先给结论再展开
when_to_use: 用户问「这题怎么做」「讲讲这道题」「为什么选 C」，或题目卡片刚被判错
version: 1.0.0
allowed_tools: [search_questions, search_knowledge_base]
---

## 步骤
1. 先确认题面
2. 点考点
...
```

| 字段 | 必填 | 用途 |
|---|---|---|
| `name` | ✅ | 展示名（`讲解一道题`）。**缺了整份 skill 跳过**并记 error |
| `description` | 建议 | 进提示词摘要的「一句话」。写得「可判断」一点（说什么、不说什么） |
| `when_to_use` | 建议 | 进摘要的「何时用」那一行，帮模型判断要不要取全文 |
| `version` | 可选 | 只展示，不做校验（skill 没有 `api_version`，也不参与插件门禁） |
| `allowed_tools` | 可选 | **只是写给模型看的建议**（YAML 列表或逗号分隔字符串都收），不做拦截/校验 |

正文随便写（Markdown）。约定：正文写「怎么做」，别写「你是谁」——
人设归 `prompts/chat/zhishi_agent.md.j2`，skill 只说流程和红线。
`backend/skills/` 里有两个能跑的样板：`explain_question`（讲一道题）、`summarize_toc`（总结目录）。

**加一个自己的 skill，三步**：

```bash
# ① 建目录（默认 storage_dir 是 backend/storage，相对 backend/）
mkdir -p backend/storage/skills/my_skill

# ② 写 SKILL.md（frontmatter 至少要有 name）
cat > backend/storage/skills/my_skill/SKILL.md <<'EOF'
---
name: 讲定语从句
description: 用户问到定语从句（that/which/who）怎么选时用
when_to_use: 用户问「定语从句怎么用」「这里该用 which 还是 that」
---
## 步骤
1. 先判断从句修饰的是人还是物
...
EOF

# ③ 生效（不重启后端）
curl -b cookies.txt -X POST http://127.0.0.1:8000/api/v1/system/plugins/reload
```

然后在设置页/接口确认：`GET /api/v1/system/skills` 里出现 `my_skill`（`source=user`）。
`description` / `when_to_use` 写得越「可判断」，模型越会用对。

### 4.4 两级加载（性能关键）

```
扫描（启动 / reload / 第一次用到）
  └─ registry._ensure_skills()                    registry.py:175
       └─ skills.skill_registry.load(plugin_roots) skills.py:401
            ├─ 扫 backend/skills/*/SKILL.md        → source=bundled
            ├─ 扫 storage/skills/*/SKILL.md        → source=user（可覆盖 bundled）
            ├─ 扫 storage/plugins/<id>/skills/**   → source=plugin（只传启用中的插件）
            └─ 每个文件只读「到第二个 --- 为止」那一小段（_read_head, skills.py:153）
               → Skill(skill_id, name, description, when_to_use, ...)  ← 不含正文

拼系统提示词（每次聊天请求）
  └─ services/chat.py:_plugin_tools_section()      → 模板变量 plugin_tools
       └─ registry.prompt_section()               registry.py:469
            ├─ 插件 prompt_parts（原样，全量）
            ├─ skill 摘要段落（新增）              skills.py:507
            └─ MCP 工具清单（原样）

模型调 use_skill(skill_id)
  └─ skills.use_skill → skill_registry.read()      skills.py:547 / 525
       └─ Skill.body() 才 read_text 读正文全文      skills.py:225
```

注入到提示词里的样子（真实输出，见 `skill_registry.prompt_section()`）：

```
## 可用技能
下面是用户/插件预置的**做法说明**。遇到对应场景时先调 `use_skill(skill_id)` 取全文再照做；没取到就别声称按它做了。
- 讲解一道题（`explain_question`）：按「考点 → 思路 → 步骤 → 易错点」四段讲一道题，先给结论再展开
  何时用：用户问「这题怎么做」「讲讲这道题」「为什么选 C」，或题目卡片刚被判错
- 总结一本书的目录（`summarize_toc`）：把一本书的目录整理成「几大块 + 每块讲什么 + 先学哪块」，不逐条罗列章节
  何时用：用户说「这本书讲什么」「帮我看看目录」「从哪一章开始学」「列个提纲」
```

**「只读 frontmatter」是怎么保证的**：`_read_head()` 逐行读到收尾的 `---` 就 `break`，
再加 80 行 / 16KB 上限兜底（防止有人忘写收尾 `---`）。测试
`test_scan_reads_only_frontmatter` 用 `Path.read_text` 探针断言「扫描阶段一次都没读正文」。

### 4.5 接口签名

`backend/src/plugins/skills.py`（模块级）：

```python
# 路径
user_skills_root() -> Path              # <storage_dir>/skills
bundled_skills_root() -> Path           # <resource_dir>/skills（开发时 backend/skills）
plugin_skills_root(plugin_path) -> Path # <插件目录>/skills

# 解析（纯函数，无副作用，最好测）
parse_frontmatter(text) -> (dict | None, str | None)     # (数据, 错误)，二者不同时有值
split_frontmatter(text) -> (dict | None, str)            # (frontmatter, 正文)
load_skill_file(path, *, skill_id, source="user", plugin_id=None) -> (Skill | None, str | None)
iter_skill_files(root) -> Iterator[(skill_id, Path)]     # 目录不存在时静默产出空

# 数据对象
@dataclass(frozen=True)
class Skill:
    skill_id: str; name: str; description: str = ""; when_to_use: str = ""
    version: str = ""; allowed_tools: tuple[str, ...] = ()
    path: Path | None = None; source: str = "user"; plugin_id: str | None = None
    display -> str            # name 或 skill_id
    body() -> str             # 读正文（去掉 frontmatter）——**只有这里读盘**
    prompt_line() -> str      # 提示词里的一行
    render() -> str           # use_skill 的返回值（标题 + 摘要 + 正文）
    summary() -> dict         # 给 status / 接口用（不含正文）

# 注册表（进程级单例 skill_registry）
class SkillRegistry:
    load(plugin_roots=None, *, user_root=None, bundled_root=None) -> None   # 全量重建
    skills() -> list[Skill]        # 按 skill_id 排序
    get(skill_id) -> Skill | None
    errors() -> list[dict]         # [{skill_id, plugin_id, source, error, path}]
    status() -> list[dict]         # summary() 列表
    prompt_section() -> str        # 「## 可用技能」段落；没有 skill 时 ""
    read(skill_id) -> str          # use_skill 的实现；取不到返回一句人话，不抛
    tools() -> Tools | None        # 没有 skill 时 None（不白占 schema）
    clear() -> None

# 给 Agent 的工具
use_skill(skill_id: str) -> str    # 工具函数本体（docstring 就是给模型的说明）
build_tools() -> Tools             # 单例工具包，工具名就是 use_skill
```

> **工具名为什么是 `use_skill` 而不是 `skills_use_skill`**：tina 的 `Tools(name=...)`
> 会把包名当命名空间前缀拼进工具名。提示词里写的是 `use_skill`，模型照提示词调就会
> 找不到工具，所以 `_rename_tool()`（`skills.py:578`）把 `Tool.name` 和 schema 里的名字
> 一起改回 `use_skill`；tina 执行时按 `Tool.name` 反查，改完调用链自洽。
> （`chat_*` 那些工具没这么做，提示词和 schema 本来就对不上，别学。）

接线（`backend/src/plugins/registry.py`）：

| 位置 | 做了什么 |
|---|---|
| `_ensure_skills()` `:175` | 懒加载；先 `_ensure_external()`（要知道哪些插件活着）再拿锁 |
| `_load_skills()` `:195` | 只把 `_external_active` 里的插件目录传进去 → **插件停用即失效** |
| `ensure_skills_loaded()` `:167` | 公开入口，只读接口用 |
| `tools()` `:400` | 追加 `use_skill` 包（有 skill 才加） |
| `prompt_section()` `:469` | 段落顺序：插件能力 → **skill 摘要** → MCP 工具 |
| `status()` `:502` | 多返回 `skills: [...]`、`skills_dir`；skill 错误并进 `errors` |
| `reload()` `:591` | `skill_registry.clear()` + `_skills_loaded = False` → 重扫（热装卸） |

HTTP（`backend/src/api/system.py`，都要登录）：

| 接口 | 返回 |
|---|---|
| `GET /api/v1/system/skills` | `{skills: [summary...], errors: [...], user_dir, bundled_dir}` |
| `GET /api/v1/system/skills/{skill_id}` | `{skill: summary, content: SKILL.md 原文}`（原样，不渲染不裁） |

### 4.6 容错

| 情况 | 行为 |
|---|---|
| frontmatter 缺失 / 没闭合 / 不是合法 YAML / 不是 mapping | 跳过这个文件，`errors` 记一条（含原因和路径），**其它 skill 照常加载** |
| 缺 `name` | 同上（错误信息里点名 `name`） |
| 目录名不能当 `skill_id`（有空格/斜杠/冒号…） | 跳过并记 error |
| 正文为空 | **摘要照常注入**；`use_skill` 返回「只有摘要，没有正文」 |
| 正文里有 `---` / 像 frontmatter 的坏 YAML | 无影响（只读了文件头，见 `test_body_fence_does_not_confuse_parser`） |
| 目录不存在（`storage/skills/` 没建） | 静默返回空列表，**不记错误**（这不是异常状态） |
| 同名 skill 冲突 | 用户 > 插件；落败的一方记 error（bundled 被用户覆盖是**正常行为**，不记错） |
| `use_skill("不存在")` | 返回「没有这个技能：x。当前可用：a、b」，**不抛异常** |
| 加载过程整个炸了 | `registry._ensure_skills()` 吞掉 + 记日志，最坏情况是提示词里没有 skill 段落 |

### 4.7 怎么调试

```bash
# ① 生效了哪些 skill（含 source / 大小 / 错误）
curl -b cookies.txt http://127.0.0.1:8000/api/v1/system/skills | python -m json.tool

# ② 模型到底会看到什么（摘要全文；正文不该出现在这里）
curl -b cookies.txt http://127.0.0.1:8000/api/v1/system/skills \
  | python -c "import json,sys;[print(s['skill_id'],'|',s['name'],'|',s['source']) for s in json.load(sys.stdin)['skills']]"

# ③ 看某份 SKILL.md 的原文（判断「模型为什么会这么答」）
curl -b cookies.txt http://127.0.0.1:8000/api/v1/system/skills/explain_question

# ④ 插件停用后它的 skill 应该消失
curl -b cookies.txt -X PATCH http://127.0.0.1:8000/api/v1/system/plugins/writing_check \
  -H "Content-Type: application/json" -d '{"enabled":false}'

# ⑤ 改了文件不重启：reload 会重扫 skill（不用重启后端）
curl -b cookies.txt -X POST http://127.0.0.1:8000/api/v1/system/plugins/reload
```

不开服务时用 Python 直接看（`cd backend`）：

```python
from src.plugins import skills
skills.skill_registry.load()                      # 只扫内置 + 用户（不传插件目录）
print(skills.skill_registry.prompt_section())     # 模型看到的摘要
print(len(skills.skill_registry.prompt_section()))# 注入成本：超过 4KB 就该砍摘要
print(skills.skill_registry.read("explain_question"))  # 正文
print(skills.skill_registry.errors())             # 哪份写歪了
```

排障顺序（和 `status()` 的字段对应）：

| 现象 | 看哪里 | 常见原因 |
|---|---|---|
| 提示词里没有「可用技能」 | `GET /system/skills` 是不是空 | 目录不存在 / 文件不叫 `SKILL.md` / frontmatter 写歪（看 `errors`） |
| 有摘要但模型不调 `use_skill` | 摘要文案 | `description` / `when_to_use` 写得太抽象，模型判断不出「什么时候用」 |
| 调了但报「没有这个技能」 | `skill_id` 拼写 | 模型把中文名当 id 了——`description` 里少写「用 `xxx` 这个 id」的提示，或 id 太难拼 |
| 插件停用了 skill 还在 | `GET /system/skills` 的 `source`/`plugin_id` | 没 reload（`reload()` 才重扫） |
| 改了 SKILL.md 没生效 | — | 同上：改文件后要 `reload()`（加载是缓存的） |
| 摘要太长吃 token | `len(prompt_section())` | `description` 写成了段落；摘要是常驻成本，控制在 2 行内 |

跑得起来的验收：

```bash
cd backend
python -m pytest tests/test_skills.py -q     # 28 个用例：解析 / 两级加载 / 插件自带 / 容错 / 接线
python -m pytest tests -q                    # 全量回归
```

### 4.8 已知边界（下一轮再说）

| 限制 | 说明 |
|---|---|
| 只有**对话 Agent** 的提示词里有「可用技能」段落 | `prompt_section()` 只被 `services/chat.py` 消费。出题/讲题/任务/编排/陪练/教练的提示词里没有这个段落；它们的 `use_skill` 是否注入取决于 `config.yml` 的 `plugins.agent_tools`（默认 **False**） |
| 不做关键词触发 | 没有 `triggers` 字段。正文只在模型主动调 `use_skill` 时进上下文（省一次工具调用的触发机制是 v3 的事） |
| `allowed_tools` 不做校验 | 只是给模型看的建议；真限制工具要改工具注入逻辑 |
| 没有设置页界面 | 后端有只读接口（`/system/skills`），前端 `PluginsPage.tsx` 还没接；查/改直接看文件 |
| 不扫内置插件目录 | `backend/src/plugins/builtin/<id>/skills/` 不参与加载（外部插件 + 用户 + bundled 三处够用） |
| skill 不能带脚本 | 要跑代码就写插件（第 3 节）；skill 是纯文本，这是它的安全边界 |

---

## 5. 调试方法

### 5.1 插件（= 现在的 skill 载体）怎么调

```bash
# 1) 装/改完 → 重载并看状态（reload 会清钩子 + 清模块 + 重挂路由，registry.py:521-551）
curl -b cookies.txt -X POST http://127.0.0.1:8000/api/v1/system/plugins/reload | python -m json.tool

# 2) 只看我的插件
curl -b cookies.txt http://127.0.0.1:8000/api/v1/system/plugins \
  | python -c "import json,sys;d=json.load(sys.stdin);print(*[p for p in d['external'] if p['plugin_id']=='writing_check'],sep='\n')"

# 3) 钩子挂到哪些事件上（排查"钩子没跑"）
curl -b cookies.txt http://127.0.0.1:8000/api/v1/system/plugins \
  | python -c "import json,sys;print(json.load(sys.stdin)['hooks'])"

# 4) 为什么没加载（plugin_id="*" 表示整个加载过程挂了，不是单个插件）
curl -b cookies.txt http://127.0.0.1:8000/api/v1/system/plugins \
  | python -c "import json,sys;print(*json.load(sys.stdin)['errors'],sep='\n')"
```

排障顺序（从外往里，对应 `status()` 的字段）：

| 现象 | 看哪里 | 常见原因 |
|---|---|---|
| `enabled: false` | `errors` 里有没有它 | 配置关了 / `register()` 抛异常 / 信任不足（`registry.py:221-233`） |
| `enabled: true` 但 `tools: []` | 工具模块顶部 | 写了 `from __future__ import annotations`（`english/tools.py:3-6`） |
| `prompt: false` | `register()` | 没调 `api.prompt_section`，或传了空串（`api.py:112-114` strip 掉） |
| 设置项不显示 | `plugin.json` 的 `settings` | 数组为空 → 设置页整块跳过（`PluginsPage.tsx:393`） |
| 改了配置没生效 | 返回值 | `PUT .../config` 只收**声明过**的 key（`api/system.py:402-409`），其余静默忽略 |
| 前端看不到扩展 | `EntityExtensions.tsx:899-906` | 键名不在 7 个里（未知键静默丢弃） |
| 钩子「时灵时不灵」 | 后端日志 | 同步钩子异常被吞（`hooks.py:83-89`）；异步钩子积压 256 会被丢（`:162-169`） |
| 改了代码没生效 | — | 没 reload（`reload()` 会 `unload_all_plugin_modules`，`registry.py:535`） |

### 5.2 跑得起来的三个验收

```bash
cd backend
python tests_plugins/verify_external.py        # 58 个 check，临时目录，不碰真实数据
python -m pytest tests/test_plugin_hooks_async.py -q   # 9 个用例：emit_async 不阻塞/吞异常/拷贝 payload + agent_tools 开关
python -m pytest tests/test_skills.py -q               # 28 个用例：frontmatter 解析 / 两级加载 / 插件自带 / 容错 / 接线
```

> ⚠️ 手册里反复引用的 `scratch/probe_plugins.py` / `scratch/probe_english_paper.py` **不在仓库里**，
> 别照着找。能跑的只有上面三个（见 `docs/插件系统现状评估.md` 第 5 节 D 类）。

### 5.3 skill 怎么调（已实现）

| 要查 | 手段 |
|---|---|
| 哪些 skill 生效了 | `GET /api/v1/system/skills`（含 `source` / `plugin_id` / `size` / `errors`）；或 `plugin_registry.status()["skills"]` |
| 模型到底看到了什么（摘要） | 同一个接口的 `skills[]`；要原文就 `GET /api/v1/system/skills/{skill_id}` |
| 为什么没触发 | 看 `errors`（frontmatter 不合法）+ 把摘要打出来看 `description` / `when_to_use` 够不够「可判断」 |
| 插件停用后 skill 还在 | 没 `reload()`；或插件本身没停（`GET /system/plugins` 看 `enabled`） |
| 注入成本 | `len(plugin_registry.prompt_section())`，超 4KB 就该砍摘要（每个 skill 建议 ≤ 2 行） |
| 正文到底多大 | `GET /system/skills` 的 `size`（字节）；正文只在 `use_skill` 时进上下文，但太大也会吃掉一轮预算 |

完整排障表见 4.7。

---

## 6. 附：术语与文件索引

| 术语 | 在知拾里的意思 | 位置 |
|---|---|---|
| `plugin-skills` | 4 篇插件教程（文档，非运行时） | `docs/plugin-skills/` |
| `SkillMastery` / `SkillNode` | 学习域知识点掌握度，与插件无关 | `frontend/src/types/index.ts:120`；`docs/TEAM.md:93-140` |
| Agent Skill | **一份 `SKILL.md`**：摘要进提示词、正文按需取，零代码 | `plugins/skills.py`；`backend/skills/`；本文第 4 节 |
| `use_skill` | 唯一的 skill 工具，返回正文全文 | `skills.py:use_skill()`；`registry.tools()` |
| `skill_registry` | skill 注册表单例（加载/查询/摘要/工具） | `skills.py:SkillRegistry` |
| `api.prompt_section` | 插件"注入模型行为"的面（全量注入） | `api.py:110-114`；`registry.prompt_section()` |
| `api.config` | 插件读设置项 | `api.py:44-57` |
| `settings`（manifest） | 设置项声明，决定设置页表单 | `external.py:257-300` |
| `emit_async` | 热路径事件投递（线程池 2 worker，积压 256 丢） | `hooks.py:104-207` |
| `extensions` 7 键 | `audio` / `words` / `dict` / `paper` / `card` / `chart` / `links` | `EntityExtensions.tsx:899-906`；`types/index.ts:338-350` |

**相关文档**：`docs/插件开发手册.md`（API 逐条）、`docs/插件系统现状评估.md`（现状与矛盾清单）、
`docs/插件能力清单.md`（能做什么/做不到什么）、`docs/插件能力扩展方案.md`（改造路线）。
