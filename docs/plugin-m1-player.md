# M1 听力播放器（player 组件）

> 里程碑：`plugin-implementation-plan.md` **M1**（player 组件 + 实体扩展 `player` 键 + 卷子页接线）
> 交付日期：2026-12-08。相关：[C2 页面 API](./plugin-c2-page-api.md)、[插件系统实施方案](./plugin-implementation-plan.md)

## 1. 交付内容

| 文件 | 说明 |
|---|---|
| `frontend/src/components/player/types.ts` | cue / 播放器数据类型 + 外部输入归一化（`normalizeCues` / `estimateCues` / `textSegments` / `formatTime` / `normalizePlayerExtension`） |
| `frontend/src/components/player/Player.tsx` | 播放器内核：`<audio>` 播放/暂停/进度/倍速/逐句跳/AB 循环/空态/卸载停声 |
| `frontend/src/components/player/Timeline.tsx` | 逐句时间轴（`CueList`，点击跳转 + 当前句高亮 + 估算提示） |
| `frontend/src/components/blocks/EntityExtensions.tsx` | 扩展槽新增 `player` 键；卷子 `PaperView` 的听力从裸 `<audio controls>` 换成 `<Player>` |
| `frontend/src/components/plugin/PluginLayoutRenderer.tsx` | C2 `{type:"player"}` 节点渲染分支 |
| `backend/src/plugins/pages.py` | C2 `player` 组件白名单 + 校验（地址/cue/每页数量） |
| `frontend/src/components/player/*.test.*`、`EntityExtensions.test.tsx` | 播放/暂停 mock、cue 跳转、AB 循环、空态、卷子接线（29 用例） |
| `backend/tests/test_plugin_c2_player.py` | player 节点校验 29 用例 |

## 2. 组件 API

```tsx
import { Player } from "@/components/player/Player"
import { CueList } from "@/components/player/Timeline"
import type { PlayerCue } from "@/components/player/types"

<Player
  src="/api/v1/plugins/english/papers/p1/audio/a1"  // 可播地址，空则显示空态卡片
  label="听力 1"                                     // 展示名
  cues={[{ start: 0, end: 4.2, text: "第一句" }]}     // 可选；外部输入，内部会清洗
  fallbackSegments={["卷面第一段"]}                    // 可选；没有真实 cue 时按文本长度估算
  preload="metadata"                                 // 可选，默认 metadata
  className="mt-2"
/>
```

| 能力 | 行为 |
|---|---|
| 播放 / 暂停 | 调原生 `HTMLAudioElement.play()` / `pause()`；`play()` 返回 Promise 时处理失败（浏览器拦截自动播放等），老 WebView 返回 `undefined` 也能走 |
| 进度 | 原生 `timeupdate` + rAF；拖动进度条 `seek()`（按已加载的 `duration` 夹取） |
| 倍速 | 0.75 / 1 / 1.25 / 1.5，设置 `audio.playbackRate` |
| 逐句跳 | 点 `CueList` 里的句子 = `audio.currentTime = cue.start`；**不改变播放/暂停状态**（精听时不会突然开声） |
| AB 循环 | 「A 点」把当前时间设为 A；播放头越过 A 后「B 点」可用；两点齐全即循环。rAF 与 `timeupdate` **两处**都做区间夹紧，后台标签页 rAF 被节流也不会冲出界。「清除 AB」取消 |
| 空态 | 没有 `src` → 虚线卡片「没有可播放的音频」；有 `src` 但无 cue → 时间轴显示「还没有逐句时间」，播放器其它控件照常可用 |
| 错误 | `error` 事件 / `play()` 被拒 → 一行红字提示，播放器结构不消失 |
| 卸载 | effect 捕获挂载时的 `<audio>` 元素，cleanup 时 `pause()`（不依赖 `ref`，避免卸载顺序问题） |
| 性能 | 播放中 rAF 推进显示，但**只在时间变化 ≥0.1s 时 `setState`**（≤10 次/秒），不按帧重渲染；暂停时只由 `timeupdate`（≈4Hz）同步 |

工具函数（`types.ts`，纯函数、有单测）：

- `normalizeCues(value)`：丢弃非法 cue（非数字/空区间/超 24h）、文本截断 200 字、按 `start` 排序、上限 500 条。
- `estimateCues(segments, duration)`：按文本长度比例切总时长，`estimated: true`，最后一段收在 `duration`。
- `textSegments(texts, limit)`：卷面正文按行切段、去空/去重/截断。
- `formatTime(seconds)`：`m:ss` / `h:mm:ss`。
- `normalizePlayerExtension(value)`：实体扩展槽 `player` 键兼容 `{src,label?,cues?}` 与 `{audio:{src,label?}, cues?}` 两种写法。

### 2.1 实体扩展槽 `player` 键

插件可以在任意实体扩展槽里塞：

```json
{
  "extensions": {
    "english": {
      "player": {
        "src": "/api/v1/plugins/english/papers/p1/audio/a1",
        "label": "听力 1",
        "cues": [{"start": 0, "end": 4.2, "text": "第一句"}]
      }
    }
  }
}
```

渲染器会：`normalizePlayerExtension` 清洗 → `absoluteUrl` 拼 API base → `<Player>`。
没有任何可用字段时整块跳过（不占位）；有 `label` 无 `src` 时显示空态卡片（比静默消失更好排查）。
仍然套在现有的 `ExtensionErrorBoundary` 里：播放器崩了只丢这一块。

### 2.2 C2 页面 `player` 节点

```python
api.page("listening", {"type": "player",
                        "src": "/api/v1/plugins/english/papers/p1/audio/a1",
                        "title": "听力 1",
                        "cues": [{"start": 0, "end": 4.2, "text": "第一句"}]})
```

后端在注册期严格校验（非法声明 → 插件加载失败）；前端渲染器再按外部输入兜一层
（`safeLinkKind` 白名单 + `normalizeCues`），脏节点整块跳过。契约见
[C2 页面 API §1.7](./plugin-c2-page-api.md)。

## 3. 卷子页怎么接线

`PaperPage` 本身不变（它只把 `extensions.english.paper` 交给通用渲染器）。接线在
`EntityExtensions.tsx` 的 `PaperView`：

1. `paper.audio[]` 每一项渲染一个 `<Player>`（原来是 `<audio controls>`）；
2. `src` 走现有 `absoluteUrl()` 拼 API base（插件路由已支持 Range/206，长音频可拖）；
3. **真实 cue**：读 `audio[].cues`（防御式 `as {cues?: unknown}`）。后端 `paper_payload`
   目前不下发这个字段（见 §4），但前端已经支持——后端以后加上就自动生效；
4. **占位 cue**：`audio.length === 1` 时，把 `paper.pages[].text` 按行切成文本段交给
   `fallbackSegments`，`Player` 在 metadata 加载完（拿到 `duration`）后按文本长度估算时间轴；
5. 空态：卷子没有音频 → 不渲染播放器，卷面/题目照常显示。

## 4. 「逐句时间从哪来」——现状（重要）

**后端 `paper_payload` 目前没有逐句时间。** `backend/src/plugins/builtin/english/papers.py`
下发的 `audio[]` 条目只有 `{id, label, src, mime, size}`，卷面 `pages[].text` 是整页纯文本。
既没有字幕文件，也没有 ASR 对齐结果。因此卷子页的「逐句跳」目前分三层：

| 来源 | 是否存在 | 行为 |
|---|---|---|
| `audio[].cues`（真实时间戳） | ❌ 后端暂未下发 | 如果插件/后端补上，播放器直接用它（优先级最高） |
| 卷面段落估算（占位） | ✅ 单段音频时 | 按行切卷面正文 → 按文本长度比例切总时长；UI 明确标注「估算，仅供跳转参考」 |
| 无字幕 | ✅ 多段音频 / 无卷面 | 只显示播放/进度/倍速/AB，时间轴显示「还没有逐句时间」 |

**为什么用估算而不是假装精确**：英文听力是连续语流，文本长度 ≠ 语速（停顿、重复、
题目之间空白都会偏），估算值只适合「大致跳到第几题/第几段」，不能当逐句字幕。
UI 必须让用户看到这是估算值，避免误导。

**后续要真时间戳时的建议路径**（不在 M1 范围）：

1. 后端上传音频时解析/对齐字幕（whisper 类 ASR 或人工字幕 SRT），存到
   `papers/{paper_id}/audio/{audio_id}.srt.json` 之类；
2. `paper_payload` 的 `audio[]` 增加 `cues: [{start, end, text}]`（秒）；
3. 前端 `PaperView` 已读取 `audio[].cues`，无需再改播放器。

## 5. 测试

```bash
cd frontend && npx vitest run src/components/player src/components/blocks/EntityExtensions.test.tsx src/components/plugin/PluginLayoutRenderer.test.tsx
cd backend && python -m pytest tests/test_plugin_c2_player.py -q
cd frontend && npx tsc -b
```

- `Player.test.tsx`（12）：播放/暂停 mock、播放失败、卸载停声、倍速、cue 跳转（不改播放状态）、
  cue 脏数据丢弃、AB 循环回绕/清除/B 点禁用、进度 seek、音频加载失败、空态。
- `types.test.ts`（10）：cue 归一化、估算时间轴、文本切段、时间格式化、扩展槽归一化。
- `EntityExtensions.test.tsx`（5）：`player` 扩展槽渲染/空态/无数据跳过；卷子 `paper.audio`
  走 `Player` 而不是裸 `<audio controls>`；无音频卷子照常渲染。
- `PluginLayoutRenderer.test.tsx`（+2）：C2 `player` 节点渲染、脏数据跳过。
- `test_plugin_c2_player.py`（29）：合法声明归一化、https/站内地址、非法地址、
  cue 结构/区间/升序/上限、每页数量上限、嵌套树计数。

## 6. 未完成 / 明确不做

- **完整 C2.1 player 布局**：多音轨、字幕轨切换、录音/回放、断点续播、
  `initial.positionMs`、键盘快捷键、字幕自动跟随滚动。
- **真实逐句时间戳**：后端未做字幕/ASR 对齐（见 §4），目前只有估算占位。
- **多段音频与卷面段落的映射**：一份卷子多段听力时，目前不做估算 cue（无法判断哪段
  对应卷面哪部分）；需要真实时间戳或后端给段落→音轨映射。
- **Android WebView / iOS 真机验证**：未在真机验证后台播放/节流、媒体自动播放策略
  （代码已做 `play()` 返回 undefined / Promise reject 的兜底）。
- **C2 `player` 的 route 存在性校验**：`src` 只是地址，registry 不校验其背后接口是否存在
  （音频地址可能由插件动态拼出）；需要更严格校验时再设计。
