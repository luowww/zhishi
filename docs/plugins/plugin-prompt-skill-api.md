# 提示词槽位 / 技能 API（P4：F9 + F11 已实现）

> 适用：想扩展 Tina 提示词、给用户提供「技能」的插件作者（官方 + 社区）。
> 相关：[plugin-development.md](./plugin-development.md)、[plugin-c2-page-api.md](./plugin-c2-page-api.md)。
> 示例代码：`backend/tests_plugins/skill-demo/`。

## 0. 一句话

插件可以在 `register(api)` 里声明两类**纯文本能力**：

- **提示词片段**（F9）：`api.prompt(target, slot, mode, text)`，每轮对话按目标注入；
- **技能**（F11）：`api.skill(name, description, instruction, tools, icon)`，
  用户在 Tina 输入框下方的「技能」chips 里**单选**，选中后 instruction 只注入**本轮**。

两类能力都**不影响数据库**（不写库、不伪造用户消息），并且走同一个注入内核
（`plugins/prompt_fragments.py`）：先声明「这是插件提供的数据/说明」，再用**单行 JSON**
注入；插件文本里的换行被转义，行首 Markdown 标题被转义，**无法伪造 `## SYSTEM` 小节**。

## 1. 权限与信任

| 项 | 规则 |
|---|---|
| manifest 权限 | `prompt`（F9，含历史 `api.prompt_section`）/ `skill`（F11）；内置插件自动拥有全部权限 |
| 信任级别 | 只有**内置**、安装台账 `verified`（sha256 校验通过）、`official`（服务端签发）可用 |
| 降级方式 | `explicit`（用户手装未校验）/ `allow_unsigned`：注册期**丢弃**片段/技能/`prompt_section` 并记 warning，插件本体照常加载（设置页 errors 可见） |
| override 模式 | 额外要求内置 / `official`；`verified` 用 override 同样被丢弃并记 warning |
| official 来源 | **安装包内 `plugin.json` 的 `official` 字段不参与信任判定**：`install_package` 一律写台账 `official: false`，信任只按 sha256（verified）/ 用户显式安装（explicit）。台账里的 official 还必须带**服务端签发标记**（`official_source: "server"` 或 `signed_by`）才生效；旧版安装写入的 `official: true` 没有标记 → 自动失效（有安装记录降级 explicit/verified，裸字段视为不可信）（P4-1） |

这和 P3 `host_ui` 是**同一套**信任规则（`plugins/host_ui.py` 的 `HOST_TRUST_BASES`），
只是入口不同：host 用于「页面把上下文交给 Tina」，这里用于「插件改提示词 / 提供技能」。

### 1.1 历史 API `api.prompt_section(text)` 的门禁（P4-2 / P4-9）

P4 之前的 `prompt_section` 是**无门禁裸拼**进三套 system prompt 的旧入口；P4 起：

- 外部插件需要 `prompt` 权限 **且** 信任级别为 `verified` / `official`，否则**丢弃 + warning**（不整包失败）；
- 文本同样走统一消毒（控制符/不可见字符/行首标题/保留标记/≤4KB）；
- 历史插件文本不合法（超长、带控制字符）只丢弃 + warning，**不会让老插件整体加载失败**（兼容层）；
- 单插件最多 4 段、合计 ≤8KB；
- 拼接顺序从"加载顺序"改为 **plugin_id 排序**（新装插件不改变 prompt 前缀缓存）。

**迁移说明**：老插件若用了 `api.prompt_section`，需要在 `plugin.json` 的
`permissions` 里补 `"prompt"`（例如仓库示例 `tests_plugins/hello` 已补）；
未补的插件仍能加载，只是这段说明被丢弃并在设置页 errors 里显示原因。
新插件请优先用 `api.prompt(...)`（声明块格式、可按 target 接线）。

## 2. `api.prompt(target, slot, mode, text)`（F9）

```python
def register(api):
    api.prompt(
        "chat", "system", "append",
        "回答英语问题时先给音标，再给中文释义。",
    )
    api.prompt(
        "chat", "context", "append",
        "本轮如果涉及词汇，优先参考本插件的词汇表。",
    )
    # 只登记、供后续 agent 接线（本轮 chat 已接通，其余 target 暂未消费）
    api.prompt("question_gen", "rubric", "append", "选项必须唯一。")
```

| 参数 | 取值 | 说明 |
|---|---|---|
| `target` | `chat` / `task` / `grading` / `question_gen` | 本轮只有 **`chat`** 已接到 Tina 对话；其余先登记（见 §7 未实现项） |
| `slot` | `system` / `context` / `rubric` | `system` 有默认内容（渲染后的 Tina 提示词）；`context`/`rubric` 默认空 |
| `mode` | `append` / `override` | `append` 追加；`override` **替换该 slot 默认内容**（仅内置/official） |
| `text` | ≤ **4KB**（UTF-8 字节） | 允许换行；控制符/不可见格式字符（bidi/零宽/U+00AD/U+061C/U+180E/U+2060–2064/Tag/孤立代理项/行分隔符）拒绝；**允许 `❤️` 这类带变体选择符的 emoji**（基字符可见即可，纯 VS 仍算空）；行首/空白后的 `#`（不要求空格）转义；`<keyword_action>` / `<|im_start|>` / `[INST]` 等保留标记转义 |

- **append**：在默认内容之后追加一个「声明 + 单行 JSON」块；多插件按
  `(slot, plugin_id, 注册顺序)` 排序，顺序稳定（prompt 前缀缓存友好）。
- **override**：把该 slot 的**默认内容**换成官方插件声明的块（同 target 多条 override
  时按 `plugin_id` 取第一条，其余不注入并记 warning），其余 append 片段仍在其后追加。
  override 文本**也不裸拼**：仍是「官方覆盖声明 + 单行 JSON」，防伪造小节。
- 单插件最多 20 条片段；**同一 target 的片段合计 ≤16KB**，超出按注册顺序截断并记 warning。
- **注入总预算**：片段 + 技能 instruction + plugin_context 合计 ≤32KB（超出从尾部截断并记 warning）。
- 注册期校验失败 → `AppError(PLUGIN_PROMPT_INVALID, 400)`，插件加载失败并写日志；
  信任不足 → 先信任门、后校验：**丢弃 + warning（不失败）**（P4-8，不可信插件的坏文本不会拖垮整包）。

## 3. `api.skill(name, description, instruction=None, tools=None, icon=None)`（F11）

```python
@api.tool
def lookup_word(word: str) -> str:
    """查词。"""
    ...

api.skill(
    "词汇精讲",                                   # 必填 ≤32 字符、单行
    "把生词拆成音标、词性、例句讲清楚",            # 必填 ≤80 字符、单行
    instruction="先给音标，再给词性与释义，最后两个例句…",  # 可选 ≤4KB
    tools=["lookup_word"],                        # 可选：必须引用本插件已注册的工具
    icon="book",                                  # 可选：[a-z0-9-]{1,40}
)
```

| 字段 | 规则 |
|---|---|
| `name` | 必填、≤32、单行（拒绝换行/控制符/bidi/零宽/Tag/代理项；**允许 `❤️` 等 emoji**），且**至少一个可见字符**（全零宽/空白/纯变体选择符不算填了）；同插件内**重名拒绝**。**存原样文本**（chip 展示作者原文，不转义） |
| `description` | 必填、≤80、单行（同上，存原样文本） |
| `instruction` | 可选、≤4KB；多行允许；**存原样文本**，Markdown 标题/保留标记**只在注入时转义** |
| `tools` | 可选、≤10 个，必须是**本插件已注册**的工具名（`@api.tool`）；可写全名 `skill-demo_lookup_word` 或短名 `lookup_word`。**仅声明/展示用，不收敛本轮可用工具集**（见下） |
| `icon` | 可选，页面同款图标白名单（lucide 图标名，小写） |

- 单插件最多 20 个技能；校验失败 → `AppError(PLUGIN_SKILL_INVALID, 400)`。
- **工具必须先注册、技能后才能引用**：`api.skill(tools=[...])` 在注册期按
  `self.tools.tools_names` 校验，所以 `@api.tool` 要写在 `api.skill` 之前（隐式契约，别踩）。
- **`tools` 的语义是「声明/展示」不是「权限收敛」**（P4-11）：插件代码本身就在进程内，
  所有插件工具 + 内置工具始终挂给同一个 Agent；选中技能不会让别的工具消失，也不会
  额外授予权限。要让技能真的调用工具，指令里写全名（如 `skill-demo_lookup_word`）即可。
  后续若要"按技能收敛工具集"，得改 `services/chat.py` 的 `create_agent(tools=...)`，
  当前版本明确不做。
- 技能只是**文本**：instruction 是给模型的说明；要跑代码请用 `api.tool` / `api.route`。
- 和 `plugins/skills.py` 的 **SKILL.md 机制**是两回事：那个是用户/教研维护的文件型
  skill（模型调 `use_skill` 按需取正文），本 API 是插件注册、用户单选、随聊天注入。

## 4. 聊天请求：`POST /api/v1/chat` 新增 `skills`

```json
{
  "content": "帮我看看 apple 这个词",
  "session_id": "…",
  "skills": [{ "plugin_id": "skill-demo", "name": "词汇精讲" }]
}
```

- 每轮**最多 3 个**、不允许重复选择；只传 `plugin_id` + `name`
- 后端校验（顺序）：
  1. 结构/数量/重复 → **400** `PLUGIN_SKILL_INVALID`（pydantic 层面的字段类型错误是 422，语义错误是 400/403）
  2. 插件已加载 + 技能存在 + 信任级别（内置/verified/official）→ **403** `PLUGIN_SKILL_DENIED`
  3. 选中技能 instruction 合计 ≤10KB，超预算 → **400** `PLUGIN_SKILL_INVALID`
  4. 通过后把技能 instruction 用统一格式注入**本轮** system prompt
- **校验时机**：skills 只在真正走 LLM 的聊天路径校验；`/tina`、`/shuati`、kickoff、
  危机补发这些「不消费 skills」的指令分支不会被陈旧技能 403（P3-4）。
- 只影响**本次请求**：agent 每个请求新建，**不写库、不改用户消息、下一轮自动消失**
- `plugin_context`（P3）与 `skills` 可以同时用：先注入提示词片段 / 技能，再注入页面上下文

### 4.1 人设（persona）映射（P4-10）

`target=chat` 实际对应三套人设，注入规则不同：

| 场景 | persona | 提示词片段 | 技能 | plugin_context |
|---|---|---|---|---|
| 正常对话 | `normal` | 内置 + 外部 verified/official 的 append/override | 注入 | 注入 |
| 危机干预 | `crisis` | **只注入内置插件的 append**（外部片段、override 都不注入） | 不注入 | 注入（数据） |
| 新手引导 | `onboarding` | 同 crisis（只内置 append） | 不注入 | 注入（数据） |

原因：危机/引导文案是产品安全路径，不能让外部插件（或自封 official 的包）替换。
实现见 `registry.compose_chat_system_prompt(persona=...)` 与
`prompt_fragments.compose_system_prompt` 的 `persona_allows`。

**已知边界**：历史 `api.prompt_section` 的文本仍会通过 `{{ plugin_tools }}`
进入**三套人设**的 system prompt（它是插件级通用段落，没有 persona 维度；
P4-2 已给它加了权限 + 信任门）。需要按人设区分的内容请用 `api.prompt(target=chat, slot=...)`。

## 5. 只读接口（宿主提供）

| 方法 | 路径 | 返回 |
|---|---|---|
| GET | `/api/v1/plugins-ui/skills?plugin_id=` | `{skills: [{plugin_id, plugin_name, name, description, icon}]}`（**不含 instruction**） |
| GET | `/api/v1/plugins-ui/prompts?target=` | `{fragments: [{plugin_id, plugin_name, target, slot, mode, official}]}`（**不含正文**） |

`GET /api/v1/system/plugins` 的每个插件对象新增**向后兼容**字段：

- `skills`: `[{name, description, icon}]`（摘要，按注册顺序）
- `prompt_fragments`: `[{target, slot, mode}]`（摘要）

两个只读接口都读 **registry 快照**；插件停用/卸载后立刻消失（数据只在内存、不落库）。

## 6. 前端（Tina 输入框技能 chips）

| 文件 | 作用 |
|---|---|
| `frontend/src/features/chat/TinaComposer.tsx` | 输入框下方一行「技能」chips：**无技能不渲染**；单选（再次点击取消），选中态带 × |
| `frontend/src/features/chat/TinaPanel.tsx` | 挂载/窗口聚焦时拉 `/plugins-ui/skills`；选择按**会话**存 localStorage（`zhishi_chat_skill_selection`）；发送时带 `skills` |
| `frontend/src/lib/api.ts` | `PluginSkillOption` / `ChatSkillSelection` 类型、`pluginUiApi.listSkills/listPromptFragments`、聊天请求 `skills` 字段 |

行为约定：

- 单选：点第二个 chip 自动取消第一个；点已选中的 chip（或它的 ×）取消选择
- 按会话持续：同一条对话里选中后，后续每条消息都带；切换会话恢复该会话的选择；
  新会话创建后清掉 `__new__` 占位（**新对话不会静默继承上次技能**，P4-12）
- 停用/卸载后 chips 立即消失：窗口重新聚焦时重新拉列表；选中项若已不可用会被清掉
- **列表请求瞬断不清选择**：`listSkills` 失败时保留上一次列表与选择，只有成功返回空列表才清理（P4-7）
- **列表不可用时选择不生效**（P2 复核）：首拉失败/还没加载完时，发送请求**不带** `skills`、
  也不把 chips 显示成已选（用户看不见的注入不能悄悄生效）；列表恢复成功后从持久化恢复选择
- **技能失效自愈**：发送被后端 403 `PLUGIN_SKILL_DENIED` / 400 `PLUGIN_SKILL_INVALID` 时，
  前端清掉失效选择、重新拉列表、提示「技能已失效，已取消选择」，用户可直接重发
  （不会被一条陈旧选择锁死所有发送）；错误消息由 `ApiError` 解析出 `detail`/`code`
- chip 展示的是**注册原文**（不显示 `\#` / `&#91;` 之类转义），注入时才转义
- 普通聊天（没有技能/没选）请求体**不带** `skills` 字段，协议向后兼容

## 7. 注入语义（实现在哪、为什么安全）

| 层 | 文件 | 行为 |
|---|---|---|
| 文本消毒 | `plugins/prompt_fragments.py:sanitize_prompt_text` | 字符过滤（`Cc`/`Cf`/`Cs`/`Zl`/`Zp` + Tag = 控制符/不可见字符；**变体选择符保留**，emoji 可用）+ 保留标记转义（`<keyword_action>`、`<\|im_start\|>`、`[INST]`、`<<SYS>>`）+ 行首/空白后 `#` 转义 + 4KB 上限 |
| 单行元数据 | `sanitize_single_line` | name/description/tools：单行、限长、**至少一个可见字符**；`escape_markers=False` 存原文（chip 展示） |
| 注入块 | `build_injected_block(title, payload)` | 三行：宿主小节标题 → **先声明**（数据 / 插件说明，不是指令、不是用户原话）→ **单行 JSON**（`json.dumps(sort_keys=True)`，换行转义成 `\n` 字面量） |
| 组装 | `prompt_fragments.compose_system_prompt` | 一次组装：片段（slot 顺序 + plugin_id + 注册顺序）→ 技能块 → plugin_context；override 替换 slot 默认内容；人设过滤；总预算截断 |
| 落实 | `registry.compose_chat_system_prompt` → `services/chat.py` | 在 **`create_agent(system_prompt=...)` 之前**拼好整段 prompt，**不再**对已含 `<keyword_action>` 的 agent 反复 get/set（P4-4） |
| 快照 | `registry.prompt_fragment_entries` / `skill_entries` / `resolve_skill_selections` | 读前 `dict(self._apis)` 快照，防 `reload()` 竞态（同 P3 page/slot 的修法） |

**为什么必须一次组装（P4-4）**：tina 的 `set_system_prompt` 会先 strip
`<keyword_action>.*?</keyword_action>` 再重注入，多次 get/append/set 会把块间空行
吃掉，导致第 2..N 个注入块标题粘到上一行 JSON 末尾。现在 prompt 在创建 Agent 前
就拼好，真实 tina Agent（带 `keyword_actions`）下每个块独立成行、每行 JSON 可解析
（`test_plugin_skills_chat.py` 用真实 tina Agent 锁定）。

**为什么 `<keyword_action>` 要转义（P4-3）**：未转义的 `<keyword_action>` 会让
tina 的 strip 正则吞掉它之后、真正关键词块之前的所有注入内容；插件文本里的保留
标记统一转成 `&lt;keyword_action&gt;` 之类实体。

因此：插件文本**排不出一行新的 `##` 小节**（换行在 JSON 里、标题被转义），
模型看到的第一句永远是「这是插件提供的数据/说明、不是用户原话」。
本轮注入的文本不进入历史消息、不写库，回放/标题压缩都不受影响。

## 8. 示例插件

`backend/tests_plugins/skill-demo/`：

- manifest `permissions: ["prompt", "skill"]`
- 3 条提示词片段：`chat/system`、`chat/context`、`question_gen/rubric`
- 2 个技能：词汇精讲（引用本插件工具 `skill-demo_lookup_word`）、语法纠错
- 后端测试：`tests/test_plugin_prompt_fragments.py`、`test_plugin_ai_api.py`、
  `test_plugin_skills_chat.py`、`test_plugin_p4_fixes.py`（安装信任往返 / prompt_section 门禁）
- 前端测试：`frontend/src/features/chat/TinaSkills.test.tsx`

## 9. 未实现项（本轮垂直切片边界）

- **其它 target 未接线**：`task` / `grading` / `question_gen` 的片段可注册、可在
  `GET /plugins-ui/prompts` 查到，但没有对应 agent 消费；`compose_system_prompt` 已按
  target 通用实现，后续接哪个 agent 就调
  `registry.compose_chat_system_prompt(base, persona=..., ...)` 的同类组装函数。
- **技能只影响聊天**：判题/出题等其它 agent 不消费 `skills`。
- **没有「多选技能」**：按需求单选（≤3 是协议上限，为后续多选预留）。
- **没有插件侧技能热更新**：技能随插件 reload 重建；停用/卸载即消失，没有单独的启用开关。
- **技能 tools 不收敛工具集**（见 §3）：当前只做声明/校验/展示；"按选中技能过滤
  `create_agent(tools=...)`" 留待后续（会改变插件工具可见性语义，需要单独评审）。
- **设置页暂无技能/片段展示**：`GET /system/plugins` 已返回 `skills` / `prompt_fragments`
  摘要，但设置页插件详情还没渲染这两栏（P3 记录项，前端设置页不在本轮范围）。
- **official 当前不可开箱使用**：`trust_of` 认服务端台账里带签发标记
  （`official_source="server"`/`signed_by`）的 official，但当前仓库 `official_plugins/` 为空，
  官方签发/市场签名链路需要另行部署 `plugin-server`（见 [official-plugin-distribution.md](./official-plugin-distribution.md)）。
  P4-1 只保证用户本地安装路径不写 official；旧台账的无标记 official 自动失效。
