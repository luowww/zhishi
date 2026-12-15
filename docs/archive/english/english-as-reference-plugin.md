> **历史归档（2026-12）**：本文描述的是 English 合并前的旧结构/早期规划，已不再作为当前开发依据。
> 当前实现见 [english-plugin.md](../../plugins/english-plugin.md)。

# 英语套件：旗舰功能 + 开发者示范工程

> 定位：英语学习是知拾的重点功能，**用插件实现**；同时作为插件系统的**参考实现**，
> 告诉开发者「插件能做什么、怎么做」。
>
> 这意味着两套验收标准：**产品验收**（功能好用）+ **教学验收**（看得懂、抄得走）。

## 1. 为什么用英语做示范

| 原因 | 说明 |
|---|---|
| 覆盖插入点最全 | 从改数据（hook）、加界面（page）、加能力（parser）、到原生（media）都能用上 |
| 有真实用户 | 考研/四六级刚需，不是编出来的场景 |
| 现有基础 | `builtin/english` 已经跑通发音/生词/查词/卷子，不是从零 |
| 分层清晰 | 可以拆成五个插件，正好对应五类能力，教学上循序渐进 |

## 2. 五个插件 = 五堂课

每个插件只演示**一类**能力，避免一个插件里塞太多东西让人看不懂。

| 插件 | 演示什么 | 对应插入点 | 开发者学完能做什么 |
|---|---|---|---|
| `english-core` | 钩子 + 扩展数据 + 工具 + 提示词 | `on("question.presented")`、`extensions`、`api.tool`、`prompt_section` | 给任何实体挂信息、给 Tina 加技能 |
| `english-wordbook` | 数据同步 + 页面 | `api.data`、`api.page` | 做有状态、跨端一致的功能 |
| `english-papers` | 上传源 + 解析器 + 入库前钩子 | `api.upload_source`、`api.parser`、`on("question.generated")` | 接入自己的内容格式 |
| `english-writing` | 判题器 + 提示词槽位 | `api.grader`、`api.prompt(target, slot)` | 改变判分与讲解方式 |
| `english-speaking` | 原生能力 + 外部 API + 同意 | `api.media.record`、`ctx.http`、`api.consent` | 做需要麦克风/外部服务的插件 |

**教学顺序就是产品顺序**：core 现在能用 → wordbook 等 A1 → papers 等 B1/B2 → writing 等 B3 → speaking 等 M1。

## 3. 代码组织

```
backend/src/plugins/builtin/
├─ english/                  # 保留：core（查词/发音/生词）
│  ├─ plugin.json
│  ├─ __init__.py           # register(api)
│  ├─ dict.py               # 词库
│  ├─ routes.py             # /dict /papers/{id}/audio
│  ├─ papers.py             # 卷子存储
│  └─ tools.py              # Tina 工具
├─ english-wordbook/         # 新：生词本 + SRS
├─ english-papers/           # 新：真题卷解析
├─ english-writing/          # 新：作文批改
└─ english-speaking/         # 新：口语评测
```

约定：

- 每个插件**独立目录、独立 manifest、独立 id**，不互相 import
- 共享逻辑（词库、分词）放 `english/` 并通过 `depends` 引用，不复制粘贴
- 每个插件必须有 `README.md`：这个插件演示了什么、怎么改、坑在哪

## 4. 教学材料（和代码一起维护）

| 材料 | 内容 | 面向 |
|---|---|---|
| `docs/plugins/plugin-development.md` | 开发入口、限制与方式 | 先读 |
| `docs/plugins/english-wordbook-plugin.md` | 完整参考实现 | 对照 |
| 每个插件的 `README.md` | 这个插件怎么工作、改哪里 | 照着改 |
| 可运行的最小样例 | `tests_plugins/hello`、`demo-lab` | 抄骨架 |

**教程建议五篇**：

1. 《写一个挂卡片的插件》—— 用 core 的 `question.presented` 简化版
2. 《让数据跨端》—— wordbook 的 `api.data` + 同步
3. 《接入自己的内容格式》—— papers 的 upload_source + parser
4. 《改变判分方式》—— writing 的 grader + prompt slot
5. 《用麦克风》—— speaking 的 media + consent

## 5. 示范工程的硬要求

因为开发者会照抄，标准要比普通业务代码高：

| 项 | 要求 |
|---|---|
| 注释 | 每个公开函数有 docstring，说明「为什么」而不只是「做什么」 |
| 测试 | 每个插件至少 3 个测试：正常路径、无权限、数据为空 |
| 错误处理 | 不吞异常；降级路径写清楚（没网/没权限/没数据） |
| 依赖 | 只依赖内置库 + 同套件插件，不引第三方 |
| 日志 | 关键路径有 `api.log.info`，排障时能看懂 |
| 命名 | 路由、工具、namespace 前缀统一（`english_*`） |

## 6. 产品验收（英语套件整体）

| 场景 | 通过标准 |
|---|---|
| 精读 | 打开英文文章 → 点生词看释义听发音 → 生词一键收藏 |
| 背单词 | 单词本按遗忘曲线给出今日复习 → 答对间隔延长 |
| 刷真题 | 上传 PDF+MP3 → 切成 40 题并绑听力 → 按年份刷整套 |
| 写作 | 提交作文 → 总分 + 分项 + 逐句修改 |
| 口语 | 跟读一句 → 4 项分数 + 错音词进生词本 |
| 多端 | 平板收藏的单词，电脑打开同一篇文章已带释义 |

## 7. 教学验收（开发者视角）

拿一个没参与过的开发者，只看文档 + 代码：

- [ ] 能在 30 分钟内跑起 `hello` 插件
- [ ] 能在 2 小时内照 `core` 写一个"给题目挂自定义卡片"的插件
- [ ] 能说清楚 `api.data` 和 `api.state` 的区别
- [ ] 知道自己需要声明哪些权限、在哪看错误日志
- [ ] 碰到 "插件没反应" 时，知道先看 `/api/v1/system/plugins` 的 errors

## 8. 排期建议

| 批次 | 内容 | 前置 | 产出 |
|---|---|---|---|
| P0 | `english-core` 打磨 + 教程 1 | 无 | 可抄的样板 + 第一篇教程 |
| P1 | `english-wordbook` + 教程 2 | A1 | 第一个有状态、跨端的示范 |
| P2 | `english-papers` + 教程 3 | B1/B2/A2/B4 | 内容接入示范 |
| P3 | `english-writing` + 教程 4 | B3/D2 | 判分扩展示范 |
| P4 | `english-speaking` + 教程 5 | M1 | 原生能力示范 |

**P0 就该做**：它不依赖任何新插入点，现在就能验证框架，而且产出的教程能立刻降低后续插件开发成本。

## 9. 一句话

**英语套件不是"顺便用插件做的一个功能"，而是"插件系统的第一份官方范本"**——
它的完成度直接决定开发者愿不愿意写插件。所以宁可在 core 上多花两周，也不要急着铺五个插件。
