# plugin-skills：照着抄就能装进知拾

四个 skill，从"最小可运行"到"带自己的路由和数据"，再到"现在做不到的面怎么绕"。

| # | skill | 你学到什么 | 用到的面 |
|---|---|---|---|
| 1 | [`01-minimal-tool.md`](./01-minimal-tool.md) | 最小插件：1 个接口 + 1 个 Tina 工具 + 1 段提示词 | route / tool / prompt |
| 2 | [`02-extensions-renderer.md`](./02-extensions-renderer.md) | 让前端**真的画出东西**：用现成的 `dict` 键挂词典卡 | hook / extensions |
| 3 | [`03-router-and-data.md`](./03-router-and-data.md) | 插件自己的 CRUD 接口 + 自己的数据目录（升级卸载不丢） | route / data_dir / tool |
| 4 | [`04-workarounds.md`](./04-workarounds.md) | 判题后、上传后、定时、图表/外链——**没有钩子时怎么绕** | route / tool / thread / 读主库 |

> 能力边界先读 `docs/插件能力清单.md`。本文只讲"怎么装、怎么写、怎么验"。

---

## 0. 三条铁律（写错一条就装不上 / 跑不起来）

1. **目录名必须等于 `plugin.json` 的 `id`**，`id` 只能 `^[a-z0-9_-]{1,64}$`。
   依据：`backend/src/plugins/external.py:70`（正则）、`:296-304`（目录名不等就跳过）。
2. **入口模块必须同时有 `PLUGIN` 字典和 `register(api)` 函数**，且 `PLUGIN["id"]` 必须等于清单 `id`。
   依据：`external.py:379-393`。
3. **工具函数所在模块不要写 `from __future__ import annotations`**。
   tina 用 `inspect.signature` 读真实类型生成 JSON Schema，推迟求值会让参数类型变成字符串。
   依据：`backend/src/plugins/builtin/english/tools.py:3-6`（真踩过的坑）。

## 1. 清单 `plugin.json` 的字段

必填 5 个：`id / name / version / api_version / entry`（`external.py:74`）。

```json
{
  "id": "myplugin",
  "name": "我的插件",
  "version": "0.1.0",
  "api_version": "1",
  "entry": "main.py",
  "description": "一句话说明（设置页会显示）",
  "official": false,
  "permissions": []
}
```

| 字段 | 规则 | 依据 |
|---|---|---|
| `id` | `^[a-z0-9_-]{1,64}$`；同时是**目录名 / 路由前缀 / extensions 键 / 工具名前缀** | `external.py:69-70` |
| `version` | `1` / `1.0` / `1.0.0` / `1.2.3-beta.1` 都收 | `external.py:72` |
| `api_version` | **主版本号**必须等于主程序的 `"1"`；`1`/`1.0`/`1.2` 都兼容，`2` 拒绝 | `external.py:57,112-122` |
| `entry` | 插件目录内的相对路径，不许 `..`/绝对路径，自动补 `.py` | `external.py:125-135` |
| `description` | 可选；不写就用入口模块 `PLUGIN["description"]` 兜底 | `registry.py:264-266` |
| `official` | `true` → 无条件加载（"官方包"）；普通插件别乱写 | `external.py:456-470` |
| `permissions` | **只存不生效**（进程内代码拦不住），写空数组即可 | `external.py:177-179` |

> 版本语义、`min_app_version`（只校验格式不拦截）、签名（只有钩子没算法）见 `docs/插件开发手册.md` 第 7 节。

## 2. 三种安装方式

前提：`/api/v1/*` 都要登录（`main.py:85-117`）。先拿 cookie：

```bash
curl -c cookies.txt -X POST http://127.0.0.1:8000/api/v1/auth/login \
  -H "Content-Type: application/json" \
  -d '{"username":"admin","password":"你的密码"}'
```

### 方式 A：按目录安装（开发期最顺）

把插件源码放在任意位置（推荐 `backend/tests_plugins/<id>/`，和其它 demo 放一起），然后：

```bash
curl -b cookies.txt -X POST http://127.0.0.1:8000/api/v1/system/plugins/install \
  -H "Content-Type: application/json" \
  -d '{"path":"tests_plugins/myplugin"}'
```

- 相对路径**以 `backend/` 为基准**：`system.py:210-213`。
- 装了之后 `data/` 会保留，改代码后 `POST /api/v1/system/plugins/reload` 就拿到新代码（外部插件模块会被清掉重载：`registry.py:236-237`、`external.py:396-402`）。

### 方式 B：打 zip 安装（分发用）

```bash
cd backend/tests_plugins/myplugin && zip -r ../myplugin.zip . && cd -
curl -b cookies.txt -X POST http://127.0.0.1:8000/api/v1/system/plugins/install \
  -F "file=@backend/tests_plugins/myplugin.zip"
```

zip 里可以**直接把文件放根目录**，也可以**只放一个顶层子目录**（`external.py:552-566`）。上限 200MB / 5000 条目（`external.py:77-78`）。

### 方式 C：手动拷目录（不想登录调接口）

```bash
cp -r backend/tests_plugins/myplugin backend/storage/plugins/myplugin
```

然后在 `backend/config.yml` 里加：

```yaml
plugins:
  allow_unsigned: true
```

否则会因"未签名也没有校验记录"被跳过并进 `errors`（`external.py:456-470`、`registry.py:221-233`）。改完重启或 `POST /api/v1/system/plugins/reload`。

> 方式 A/B 走安装接口，会自动记台账（`trust=explicit`），**不需要**开 `allow_unsigned`。
>
> 路径基准：开发态相对 `backend/`；冻结成 exe 后相对 exe 目录（`core/config.py:244-250`）。

### 装完怎么确认

```bash
curl -b cookies.txt http://127.0.0.1:8000/api/v1/system/plugins | python -m json.tool
```

看 `external[]` 里你的插件：`enabled` / `routes` / `tools` / `trust` / `data_dir`（`registry.py:464-480`）。
看 `errors[]` 里为什么没跑起来。

> 注意：设置页目前**只渲染内置插件**（`frontend/src/features/settings/PluginsPage.tsx:100-156`），外部插件得靠这个接口看。见 `docs/插件能力清单.md` 5.2。

## 3. 能往 `extensions` 里塞哪几个键

只有 4 个键会被前端画出来，**其它键静默丢弃**（`frontend/src/components/blocks/EntityExtensions.tsx:555-559`）：

| 键 | 长什么样 | 前端画成 | 依据 |
|---|---|---|---|
| `audio` | `[{label?, src?, text?, lang?}]` | 发音按钮（有 src 播文件，否则 TTS） | `types/index.ts:198-207`；`EntityExtensions.tsx:48-124` |
| `words` | `[{word, phonetic?, meaning?, audio?, dictUrl?}]` | 词条 chip（点发音、hover 查释义） | `types/index.ts:209-217`；`EntityExtensions.tsx:134-221` |
| `dict` | `{word, phonetic?, meanings?, examples?}` | 一张词典卡 | `types/index.ts:219-225`；`EntityExtensions.tsx:225-254` |
| `paper` | 整卷（卷面/听力/题目） | 卷子视图 | `types/index.ts:262-281`；`EntityExtensions.tsx:430-534` |

**加第 5 个键（`chart`/`video`/`card`）需要改前端**，插件作者自己做不到 —— 原因和改法见 `docs/插件能力清单.md` 3.3。

## 4. 写插件时的其它硬约束

| 约束 | 为什么 | 依据 |
|---|---|---|
| 钩子必须**毫秒级**返回 | `emit` 是同步内联在请求路径里的，没有超时；慢钩子直接拖慢列表接口 | `hooks.py:55-75` |
| 钩子抛异常会被吞掉 | 只记 warning，主流程继续；所以**调试要看日志**，别指望接口报错 | `hooks.py:66-72` |
| `register(api)` 在 registry 锁内执行 | 里面**别**调 `plugin_registry.status()/tools()`，会死锁整个启动/安装 | `registry.py:131,250` |
| 工具只进**聊天 Agent** | 出题/任务/导师 Agent 拿不到插件工具 | `chat.py:302-319,866,884` |
| prompt 只进**聊天**的 `zhishi_agent.md.j2` | 新手引导态、危机态有工具但没说明 | `prompts/chat/zhishi_agent.md.j2:62-64` |
| 外部插件 import 主程序要写 `from src.xxx import ...` | 插件模块名是 `zhishi_plugin_<id>`，相对导入到不了主程序 | `external.py:104-106,343-376`；`tests_plugins/hello/main.py:44-53` |
| 插件内部互相 import 用 `from . import helper` | 入口在根目录时入口模块自身就是包根 | `external.py:361-365` |
| 数据只写 `api.data_dir` | 主库加表没有迁移机制 | `api.py:42-52` |

## 5. 调试三件套

```bash
# 1) 装/改完 → 重载并看状态
curl -b cookies.txt -X POST http://127.0.0.1:8000/api/v1/system/plugins/reload | python -m json.tool

# 2) 看钩子挂到哪些事件上（排查"钩子没跑"）
curl -b cookies.txt http://127.0.0.1:8000/api/v1/system/plugins | python -c "import json,sys;print(json.load(sys.stdin)['hooks'])"

# 3) 看插件目录和错误
curl -b cookies.txt http://127.0.0.1:8000/api/v1/system/plugins | python -c "import json,sys;d=json.load(sys.stdin);print(d['plugins_dir']);print(*d['errors'],sep='\n')"
```

`hooks` 字段来自 `hooks.describe()`（`hooks.py:106-111`），格式 `<plugin_id>@<priority>`。
