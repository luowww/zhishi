# 插件系统开发手册（本轮：M0–M2）

> 给动手写代码的人。看完这一份就能开工。
> 上游文档：[实施方案](./plugin-implementation-plan.md) · [设计](./plugin-extension-design.md) · [A1 契约](./plugin-a1-contract.md)
>
> **本轮范围**：音频 Range、player 组件、C2 页面宿主。
> **本轮不做**：A1 数据同步、C6 SDK、录音、加载队列。

## 0. 阅读顺序

1. 本文 §1 插入点地图（知道改哪里）
2. 本文 §2 开发顺序（知道先做什么）
3. 本文 §5 测试方案（知道怎么验）
4. 需要细节再翻实施方案 §3

---

## 1. 插入点地图

### 1.1 现有插入点（已实现，改它们要小心）

| 插入点 | 位置 | 说明 |
|---|---|---|
| 插件 API 句柄 | `backend/src/plugins/api.py:30` | `route`(76) / `tool`(84) / `on`(98) / `prompt_section`(111) / `config`(48) / `data_dir`(61) |
| 路由挂载 | `backend/src/plugins/registry.py:417` | `mount_routes`；`_route_insert_index`(432) 记住插入位置 |
| 插件路由同步 | `registry.py:437` | `_sync_routes`（热重载时重挂） |
| 应用启动挂载 | `backend/src/main.py:81` | **必须在 SPA 兜底之前** |
| 鉴权中间件 | `main.py:111` | `_auth_guard`，`/api/v1/*` 全局登录 |
| SPA 兜底 | `main.py:342` | `{full_path:path}` catch-all，**晚于它注册的路由全部失效** |
| manifest 白名单 | `backend/src/plugins/external.py:235` | **字典白名单，新字段不加就静默丢弃** |
| 卷子渲染 | `frontend/src/components/blocks/EntityExtensions.tsx:480` | `PaperView`，当前是裸 `<audio>`(507) |
| 扩展槽容器 | 同文件 `:884` | `EntityExtensionsView`，逐个插件隔离渲染 |
| 英语音频路由 | `backend/src/plugins/builtin/english/routes.py:121` | `get_audio_route`，当前 `Response` 全量 |
| 英语音频上传 | 同文件 `:103` | `await file.read()` 全量进内存 |
| 英语卷子存储 | `backend/src/plugins/builtin/english/papers.py` | JSON 落盘；音频上限 200MB |

### 1.2 本轮新增的插入点

| 新插入点 | 加在哪 | 形态 |
|---|---|---|
| `api.page(...)` | `plugins/api.py`（新方法）+ `plugins/page.py`（新文件） | 插件声明页面 |
| `extensions.<plugin>.player` | `frontend/src/types/index.ts` + `EntityExtensions.tsx` | 实体内嵌播放器 |
| `GET /api/v1/plugins/pages` | `api/plugins.py`（新文件） | 前端拉页面清单 |
| `GET /plugin-ui/*` | `main.py`（**提前挂载**） | C6 静态托管（下一轮） |

---

## 2. 开发顺序

### T1 音频 Range + 流式上传（1–2 天）

**为什么先做**：纯后端、零前端风险、立刻修复现有大文件 seek（现在带 Range 也返回 200 全量）。

**改哪里**

| 文件 | 改动 |
|---|---|
| `backend/src/plugins/builtin/english/papers.py` | 新增 `get_audio_path(paper_id, audio_id) -> (Path, mime, name) \| None`：校验 id 正则、拼路径、`is_file()`、防穿越 |
| `backend/src/plugins/builtin/english/routes.py:121` | `Response(content=bytes)` → `FileResponse(path, media_type=mime)` |
| 同文件 `:103` | 上传改流式落盘（分块写），不要 `await file.read()` |

**验收**

```bash
# 206 + content-range
curl -s -D- -o /dev/null -H "Range: bytes=0-1023" \
  http://127.0.0.1:17780/api/v1/plugins/english/papers/<id>/audio/<aid>
# 期望：HTTP/1.1 206 Partial Content，accept-ranges: bytes
```

**注意**：该路由仍走全局登录中间件（音频不会变成匿名静态文件）。

### T2 player 组件（4–5 天）

**改哪里**

| 文件 | 改动 |
|---|---|
| `frontend/src/components/player/types.ts` | `PlayerSpec` / `PlayerEvent` / `parsePlayerSpec()`（不可信输入校验） |
| `.../player/timeline.ts` | 有序数组 + 二分 + 单调推进（媒体 agent 已给实现，10 万随机点验证过） |
| `.../player/wav.ts` | `decodeAudioData` → `OfflineAudioContext(1ch, 16k)` → WAV 16bit |
| `.../player/useRecorder.ts` | `getUserMedia` + `MediaRecorder` + 权限错误文案 + 清理 |
| `.../player/PlayerLayout.tsx` | 播放/进度/倍速/AB/字幕高亮/断点续播/键盘 |
| `frontend/src/types/index.ts` | `EntityPaper` 加 `player?: PlayerSpec` |
| `EntityExtensions.tsx:480` | `PaperView` 若有 `paper.player` → 渲染 `PlayerLayout`，否则保留旧 `<audio>` |
| `EntityExtensions.tsx:507` | 旧 audio 保留为降级分支 |

**验收**

- 卷子页：播放、拖动 seek、±5s、倍速、AB、点字幕跳转、自动高亮
- 无 `segments` 时只显示音频，不白屏
- 音频 404 → "本机没有这段音频（不参与同步）"
- 非法 `spec` → 整块不渲染（走现有 `ExtensionErrorBoundary`）

### T3 C2 页面宿主（3–4 天）

**改哪里**

| 文件 | 改动 |
|---|---|
| `backend/src/plugins/page.py` | 新增：`PageDef` 校验与序列化 |
| `backend/src/plugins/api.py` | 加 `def page(self, **kwargs)` |
| `backend/src/plugins/registry.py` | 收集各插件 pages；`status()` 增字段 |
| `backend/src/api/plugins.py` | 新增：`GET /api/v1/plugins/pages`、`GET /api/v1/plugins/pages/{plugin_id}/{page_id}` |
| `backend/src/plugins/external.py:235` | 白名单加 `pages`（**不加就静默丢弃**） |
| `backend/src/main.py:81` | `/plugin-ui` 预留在 SPA 兜底之前（下一轮用，本轮先占位注释） |
| `frontend/src/routes/index.tsx` | 加 `/plugins/:pluginId/:pageId` |
| `frontend/src/components/plugin/PluginPage.tsx` | 按 `layout` 分发（本轮只实现 `player`） |
| `frontend/src/components/plugin/layouts/PlayerPage.tsx` | 复用 `PlayerLayout` |
| `frontend/src/data/nav.ts` | 动态入口（拉 `/plugins/pages` 后出现） |
| `plugins/builtin/english/plugin.json` | 加 `pages: [{id:"listening", layout:"player", ...}]` |

**验收**

```
manifest 声明 pages → GET /plugins/pages 能看到 → 侧栏出现入口
→ 点进去能播 → 刷新后入口还在 → 插件禁用后入口消失
```

### T4 教程 1（1 天，与 T2 并行）

`docs/plugin-tutorial-01-card.md`：从空目录到「给题目挂一张卡片」，30 分钟能跑。

---

## 3. 本轮改动清单

### 新增文件

| 文件 | 职责 |
|---|---|
| `backend/src/plugins/page.py` | 页面定义校验/序列化 |
| `backend/src/api/plugins.py` | 页面清单接口（后续加 token/data） |
| `frontend/src/components/player/types.ts` | 类型 + 不可信输入校验 |
| `frontend/src/components/player/timeline.ts` | 时间轴算法 |
| `frontend/src/components/player/wav.ts` | 录音转 WAV |
| `frontend/src/components/player/useRecorder.ts` | 录音 hook |
| `frontend/src/components/player/PlayerLayout.tsx` | 播放器组件 |
| `frontend/src/components/plugin/PluginPage.tsx` | C2 页面宿主 |
| `frontend/src/components/plugin/layouts/PlayerPage.tsx` | player 布局 |

### 修改文件

| 文件 | 改动 |
|---|---|
| `backend/src/plugins/builtin/english/papers.py` | `get_audio_path()` |
| `backend/src/plugins/builtin/english/routes.py` | FileResponse + 流式上传 |
| `backend/src/plugins/api.py` | `page()` |
| `backend/src/plugins/registry.py` | 汇总 pages |
| `backend/src/plugins/external.py` | 白名单加 `pages` |
| `backend/src/main.py` | `/plugin-ui` 占位挂载 |
| `frontend/src/types/index.ts` | `EntityPaper.player` |
| `frontend/src/components/blocks/EntityExtensions.tsx` | player 分支 |
| `frontend/src/routes/index.tsx` | 插件页路由 |
| `frontend/src/data/nav.ts` | 动态入口 |
| `plugins/builtin/english/plugin.json` | `pages` 声明 |

---

## 4. 本地环境

```powershell
# 后端（实例 1）
$env:ZHISHI_CONFIG="$env:TEMP\zhishi-dev\config.yml"
$env:ZHISHI_DEVICE_PLATFORM="desktop"
python -m uvicorn src.main:app --host 127.0.0.1 --port 17780

# 前端开发（热更新，别用 dist）
cd frontend
npm run dev          # Vite 5173，代理到 17780
```

**装插件**：把目录放到 `backend/storage/plugins/<id>/`，开 `plugins.allow_unsigned: true`，然后：

```
POST /api/v1/system/plugins/reload
GET  /api/v1/system/plugins        # 看 errors 字段
```

**常见"改了没反应"**：manifest 字段没进白名单（静默丢弃）、目录名 ≠ id、未签名被跳过、前端读的是 dist 没重新 build。

---

## 5. 测试方案

### 5.1 单测（必须新增）

| 文件 | 用例 |
|---|---|
| `backend/tests/test_english_audio_range.py` | `test_range_returns_206`、`test_content_range_header`、`test_no_range_returns_200`、`test_missing_audio_404`、`test_path_traversal_rejected` |
| `backend/tests/test_plugin_pages.py` | `test_page_declared_listed`、`test_page_payload_serialized`、`test_unknown_page_404`、`test_pages_survive_manifest_whitelist` |
| `frontend/src/components/player/timeline.test.ts` | 半开区间、空隙返回 -1、回退、单调推进、乱序输入被排序 |
| `frontend/src/components/player/types.test.ts` | 非法 src 被过滤、超长 text 截断、空 audios 返回 null |
| `frontend/src/components/blocks/PaperView.test.tsx` | 有 player 用新组件、无 player 走旧 audio、非法 spec 不白屏 |

### 5.2 集成（手工，必须走一遍）

| 场景 | 期望 |
|---|---|
| 上传 100MB 音频 | 不 OOM，进度正常 |
| 播放中拖动到 80% | 只发 Range，秒出 |
| 播放中切到别的页面再回来 | 位置保留（断点续播） |
| 换一台设备打开同一试卷 | 显示"本机没有这段音频"，不白屏 |
| 插件禁用后 | 侧栏入口消失，页面 404 友好提示 |

### 5.3 回归（改动 main.py/registry 后必跑）

```powershell
cd backend; python -m pytest tests -q          # 期望 256 passed
cd frontend; npx tsc -b; npx vitest run        # 期望 198 passed
```

重点看：`test_plugin_hooks_async.py`、`test_multi_user.py`、`test_sync*`。

---

## 6. 提交与回滚

| 项 | 约定 |
|---|---|
| 分支 | `feature/plugin-player`（从 `feature/zhixu-sync` 切） |
| 粒度 | T1/T2/T3 各一个 commit，附验收命令输出 |
| 回滚 | 每个 T 独立提交，可单独 revert |
| 风险点 | `main.py` / `registry.py` 改动单独一个 commit，便于定位回归 |

---

## 7. 开工前确认清单

- [ ] 本轮只做 M0–M2（音频 Range、player、C2 宿主），不做 A1/C6/录音
- [ ] 基础听力走 C2 player，不走 C6
- [ ] 音频不同步，只同步引用（`ref`）
- [ ] 老卷子的裸 `<audio>` 保留为降级分支
- [ ] 改完 `main.py`/`registry.py` 必须跑全量回归
- [ ] 新增 manifest 字段必须同时改 `external.py` 白名单
