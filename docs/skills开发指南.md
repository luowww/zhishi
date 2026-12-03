# skills 开发指南

> **先说结论**：**代码里没有 skill 机制**。`backend/` 下 `grep -ri skill` **零命中**——没有 `api.skill()`、
> 没有 `SKILL.md` 加载器、没有 `storage/skills/`、没有 skill 相关的表或路由。
> 所以本文分两半：
> **① 今天就能用的**（第 2～4 节）——仓库里已有的 `docs/plugin-skills/` 教程体系，以及「用插件写一个 skill 形态的能力包」；
> **② 设计构想（尚未实现）**（第 5～6 节）——真正的 Agent Skill 机制长什么样、该落在哪几个文件、怎么分期做。
>
> 核对依据：`backend/src/plugins/**`、`backend/src/agents/**`、`backend/src/services/chat.py`、
> `frontend/src/types/index.ts`。凡引用都给 `文件:行号`。

---

## 0. 一句话说清 "skill" 在知拾里现在指什么

| 出现位置 | 指什么 | 有代码吗 |
|---|---|---|
| `docs/plugin-skills/*.md` | **4 篇照着抄的插件教程**（"skill" = 教程单元，不是运行时概念） | 是文档，不是代码 |
| `frontend/src/types/index.ts:120`、`docs/TEAM.md` | **学习域的知识点掌握度**（`SkillMastery` / `SkillNode` / KT 模型），与插件毫无关系 | 是前端/算法概念 |
| 「Agent Skill」（能力包 / 提示词包） | **不存在**。`grep -ri "skill" backend/` 零命中 | ❌ |

所以本文第 2～4 节讲「已有的那个 skill」，第 5 节起讲「你想的那个 skill 怎么实现」。

---

## 1. skills 和插件的区别

### 1.1 现在（skill = 教程）

`docs/plugin-skills/` 是**写给插件作者的 4 篇教程**，每篇一个可复制的完整例子（`docs/plugin-skills/README.md:5-10`）：

| # | 文件 | 教什么 | 用到的面 |
|---|---|---|---|
| 1 | `01-minimal-tool.md` | 最小可运行插件：1 个接口 + 1 个工具 + 1 段提示词 | `route` / `tool` / `prompt` |
| 2 | `02-extensions-renderer.md` | 让前端真的画出东西 | `hook` / `extensions` |
| 3 | `03-router-and-data.md` | 插件自己的 CRUD + 数据目录 | `route` / `data_dir` / `tool` |
| 4 | `04-workarounds.md` | 现在做不到的面怎么绕 | `route` / `tool` / 线程 / 读主库 |

**它们不参与任何运行时**：不会被后端扫描、不会被 Agent 读取、不占 `extensions` 键。
删掉整个目录，程序行为零变化。

### 1.2 将来（skill = 能力包）的定位区别

如果要做成「Agent 能按需加载的能力包」，它和插件是**两个层次**的东西：

| 维度 | 插件（已实现） | skill（构想） |
|---|---|---|
| 本质 | 一个 **Python 包**，注册面（route/tool/hook/prompt） | 一份 **Markdown 说明书 + 可选资源文件** |
| 谁能写 | 会 Python 的人 | 会写文档的人（这是做 skill 的全部理由） |
| 加载方式 | 扫描 `storage/plugins/*/plugin.json`，动态 import | 构想：扫描 `skills/*/SKILL.md`，读 frontmatter |
| 生效方式 | 注册到 `PluginAPI`（路由/工具/钩子/提示词） | 构想：注入系统提示词（全文或摘要）+ 可选注册 1 个工具 |
| 粒度 | 一个领域（英语、化学） | 一个任务/套路（"怎么批改作文"、"怎么出选择题"） |
| 能不能跑代码 | 能（进程内，完全信任） | 构想：**不能**（纯文本），要跑代码就写插件 |
| 卸载风险 | 高（有代码） | 低（只有文本） |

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

## 3. 一个最小可用的 skill 示例（**现在就能跑通**）

因为 skill 运行时不存在，**「最小可用的 skill」今天只能落成「一个插件」**。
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
| ✅ 让模型按固定流程做事 | `prompt_section` 每次聊天都进系统提示词 | `registry.py:417-437`；`services/chat.py:1028,1032-1044` |
| ✅ 让用户调参数 | `settings` + `api.config` + 设置页表单 | `external.py:257-300`；`api.py:44-57` |
| ✅ 按需取长文档 | 注册一个工具 | `api.py:83-93` |
| ✅ 只在聊天里生效 | 工具默认只进聊天 Agent | `services/chat.py:378-380`；`agent_tools.py:10-17` |
| ❌ 只在"批改作文"时注入 | 提示词是**常驻**的，没有按场景触发的机制 | 无代码 |
| ❌ 让模型自己"发现"有这个 skill | 现在是全量注入，不是按需加载 | 无代码 |
| ❌ 出题/讲题 Agent 用它 | 那些 Agent 没有 `plugin_tools` 插槽 | `registry.py:417-437` 只被 `chat.py` 消费 |
| ❌ 携带可执行脚本 | 插件能跑 Python，但那是插件不是 skill | 见第 5 节 |

---

## 4. 设计构想：Agent Skill 机制（**尚未实现**）

> 本节是设计，不是现状。写它是因为「skill = 一份 Markdown 就能扩展模型行为」这件事对知拾很值：
> 用户/教研能自己写「怎么讲定语从句」「怎么批改作文」，不用碰 Python。
> 下面的格式与落点都按现有代码结构设计，**照着做不需要新机制**（复用 `external.py` 的扫描 + `prompt_section` 的注入）。

### 4.1 目标与非目标

**目标**

1. 一份 `SKILL.md`（Markdown + frontmatter）丢进目录就能生效，**零代码**。
2. 两级加载：**常驻只有一行摘要**（name + description），正文按需注入——避免几十个 skill 把上下文吃光。
3. 与插件同一套开关/信任/热重载语义，不引入第二套生命周期。

**非目标**

1. 不做沙箱、不做权限——skill 是文本，本来就没有代码执行。
2. 不做"skill 带脚本"（要脚本就写插件）。
3. 不做 skill 之间的依赖解析（第一版）。

### 4.2 格式草案：`SKILL.md`

```markdown
---
name: writing_check
title: 作文批改
description: 用户发来英语作文要批改时用；按内容/语言/结构三项打分并给修改建议
version: 0.1.0
api_version: "1"
enabled: true
triggers: ["批改", "作文", "writing"]      # 可选：只用于提示模型"什么时候想起我"
resources: ["rubric.md"]                    # 可选：同目录下的资料文件
---

# 作文批改

## 什么时候用
用户把一篇英语作文贴进来，或说"帮我看看这篇写得怎么样"。

## 怎么做
1. 先通读，用一句话说这篇作文想表达什么。
2. 按 内容 / 语言 / 结构 三项各给一个分数，每项举一个原文例子。
3. 最多 3 条修改建议，按"改完收益最大"排序。
4. 不重写整篇，不编造原文里没有的错误。

## 红线
- 不要给"多读多写"这种空建议。
- 学生说"随便看看"时也只输出这三段，不要扩展成课程规划。
```

**为什么是 Markdown + frontmatter**：与 `plugin.json` 同构（都是"清单 + 内容"），
用户能直接在编辑器里改；解析只需 `yaml.safe_load` 一次（`backend/requirements.txt` 里已有 pyyaml——`core/config.py` 就在读 yml）。

### 4.3 存放位置（三个选项）

| 方案 | 路径 | 优点 | 缺点 |
|---|---|---|---|
| **A（推荐）** | `<storage_dir>/skills/<name>/SKILL.md` | 与 `plugins/` 平级，装/卸/备份一致；用户数据目录里可写 | 要新写一个扫描器（可照抄 `external.iter_external`） |
| B | `backend/prompts/skills/<name>.md.j2` | 复用现成的 `render_prompt`（`core/prompts.py`）与 `/system/prompts` 浏览接口（`api/system.py:438-501`） | 只读目录，用户装不了；和"提示词模板"混在一起 |
| C | 塞进插件目录 `plugins/<id>/skills/*.md` | 零新增扫描器；skill 天然属于某个插件 | 用户单独写 skill 也得先建插件（把简单的事变复杂） |

**推荐 A + C 都支持**：全局 `storage/skills/`（用户自己写的）+ 插件内 `skills/`（插件作者附带的，跟着插件装/卸）。

### 4.4 加载与注入（复用现有两条链）

```
启动/reload
  └─ registry._load_skills()                      # 新增，位置：registry.py:157-160 的 _ensure_loaded 里
       ├─ 扫 <storage_dir>/skills/*/SKILL.md      # 照 external.iter_external 的容错写法
       ├─ 扫 storage/plugins/*/skills/*.md        # 插件附带的（可选，二期）
       └─ 解析 frontmatter → SkillPack(name, title, description, body, resources)

拼系统提示词（每次聊天请求）
  └─ services/chat.py:1032-1044 的 _plugin_tools_section()
       └─ registry.prompt_section()              # registry.py:417-437
            ├─ 已有：插件 prompt_parts（全量）
            └─ 新增：skill 摘要清单（**只有 name + description + 触发词**）
                     "## 可用的技能
                      - `writing_check`（作文批改）：用户发来作文要批改时用
                      需要细则时调 get_skill('writing_check')"
```

**按需取正文**：注册一个内置工具 `get_skill(name)`（在 `registry` 初始化时塞进一个内部 `Tools`），
模型判断需要时调它，正文才进上下文。**这就是「两级加载」**：摘要常驻（几十 token/个），正文按需（几百 token）。

> 为什么不用"全量注入"：现有 `prompt_section` 就是全量注入（`api.py:118-122`），
> 一个插件写 2KB 领域说明还行，10 个 skill 各 2KB 就是 20KB 常驻——直接把正文预算吃穿
> （手册 `11.4` 也提过同样的顾虑：出题 prompt 里领域知识建议上限 1～2KB）。

### 4.5 skill 怎么被 Agent 使用

| 阶段 | 做法 | 落到哪 |
|---|---|---|
| 现在（无 skill） | 插件在 `register` 里 `api.prompt_section(...)`，全量进聊天提示词 | `api.py:110-114` |
| skill v1 | 摘要清单进 `prompt_section()`，正文靠 `get_skill` 工具按需取 | `registry.py:417-437` + 新工具 |
| skill v2 | 让 `prompt_section(target=...)` 支持定向注入（比如只进出题 Agent） | `api.py:110` 加参数 + `registry` 加 `question_gen_section()`（手册 `11.4` 方案 a） |
| skill v3 | 关键词触发：`triggers` 命中用户消息时才注入正文（省一次工具调用） | `services/chat.py` 拼 prompt 处（`:1028`） |

### 4.6 分阶段实现建议（附落点）

| 期 | 做什么 | 改动点 | 工作量 |
|---|---|---|---|
| 1 | 只读扫描 + 摘要注入 | 新文件 `backend/src/plugins/skills.py`（照 `external.py:373-422` 的扫描容错写法）；`registry.py:157-160` 加 `_ensure_skills()`；`registry.py:417-437` 拼摘要 | 1 天 |
| 2 | `get_skill` 工具 + 状态可见 | `registry.py` 加一个内部 `Tools`；`status()`（`:441-519`）加 `"skills": [...]` | 半天 |
| 3 | 设置页开关 + 列表 | `api/system.py:331-336` 返回里带 skills；`PluginsPage.tsx` 加一段列表（`GET/PATCH` 复用现有开关写法 `api/system.py:504-515`） | 1 天 |
| 4 | 插件内 `skills/` + 校验 | `external.iter_external` 之后追加扫描；`plugin.json` 加可选字段 `skills: ["skills/"]` | 1 天 |
| 5 | 定向注入（`target`） | `api.py:110`、`registry.py:417`、`agents/question_gen_agent.py` 两处 `render_prompt` | 1 天 |

**验收**（照 `tests_plugins/verify_external.py` 的风格写一个新脚本，临时 `storage_dir`，不碰真实数据）：

1. 丢一个 `SKILL.md` 进 `storage/skills/x/` → `status()["skills"]` 里出现它，`enabled=true`；
2. frontmatter 缺 `name` / `api_version` 不匹配 → 进 `errors`，其它 skill 照常加载；
3. 系统提示词里**只有摘要**，没有正文（断言 `"## 怎么做"` 不在 prompt 里）；
4. `get_skill("x")` 返回正文；`get_skill("不存在")` 返回一句人话而不是抛异常；
5. 删掉目录 + `reload()` → 摘要消失（热卸载）。

### 4.7 必须先想清楚的三个坑

1. **skill 与插件的提示词会打架**。两者都往系统提示词末尾追加（`registry.py:417-437`），
   顺序是 `_apis` 的插入顺序 + skill 摘要在后。要定一条规矩：**skill 只说"怎么做"，插件说"有什么能力"**，避免互相覆盖。
2. **提示词是常驻成本**。`services/chat.py:1025-1026` 的注释明确说过「系统提示词是 prompt 缓存的前缀，放会变的东西 = 每次全价重算」。
   所以 skill 摘要必须**稳定**（别把时间戳/随机数写进去），否则缓存全失效。
3. **谁来审内容**。skill 是自然语言，模型会照着做——一份写坏的 skill 能让 Tina 变得很怪，且**没有报错**。
   建议 v1 就加一个「查看当前生效的 skill 全文」的设置页入口（复用 `/system/prompts` 那套只读浏览，`api/system.py:438-501`）。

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

### 5.2 跑得起来的两个验收

```bash
cd backend
python tests_plugins/verify_external.py        # 58 个 check，临时目录，不碰真实数据
pytest tests/test_plugin_hooks_async.py -q     # 9 个用例：emit_async 不阻塞/吞异常/拷贝 payload + agent_tools 开关
```

> ⚠️ 手册里反复引用的 `scratch/probe_plugins.py` / `scratch/probe_english_paper.py` **不在仓库里**，
> 别照着找。能跑的只有上面两个（见 `docs/插件系统现状评估.md` 第 5 节 D 类）。

### 5.3 skill 机制做出来之后怎么调（预留）

| 要查 | 手段 |
|---|---|
| 哪些 skill 生效了 | `GET /api/v1/system/plugins` 的 `skills[]`（新增） |
| 模型到底看到了什么 | 复用 `/api/v1/system/prompts` 的只读浏览（`api/system.py:438-501`），加一个 `GET /api/v1/system/skills/{name}` |
| 为什么没触发 | 看 `status()["errors"]`（frontmatter 不合法）+ 把摘要清单打出来看 `description` 写得够不够"可判断" |
| 注入成本 | 打印 `len(plugin_registry.prompt_section())`，超 4KB 就要拆摘要 |

---

## 6. 附：术语与文件索引

| 术语 | 在知拾里的意思 | 位置 |
|---|---|---|
| `plugin-skills` | 4 篇插件教程（文档，非运行时） | `docs/plugin-skills/` |
| `SkillMastery` / `SkillNode` | 学习域知识点掌握度，与插件无关 | `frontend/src/types/index.ts:120`；`docs/TEAM.md:93-140` |
| Agent Skill | **不存在**，本文第 4 节的构想 | — |
| `api.prompt_section` | 现在唯一"注入模型行为"的插件面 | `api.py:110-114`；`registry.py:417-437` |
| `api.config` | 插件读设置项 | `api.py:44-57` |
| `settings`（manifest） | 设置项声明，决定设置页表单 | `external.py:257-300` |
| `emit_async` | 热路径事件投递（线程池 2 worker，积压 256 丢） | `hooks.py:104-207` |
| `extensions` 7 键 | `audio` / `words` / `dict` / `paper` / `card` / `chart` / `links` | `EntityExtensions.tsx:899-906`；`types/index.ts:338-350` |

**相关文档**：`docs/插件开发手册.md`（API 逐条）、`docs/插件系统现状评估.md`（现状与矛盾清单）、
`docs/插件能力清单.md`（能做什么/做不到什么）、`docs/插件能力扩展方案.md`（改造路线）。
