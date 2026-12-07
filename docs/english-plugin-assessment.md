# 英语学习插件评估（官方）

> 结论先行：知拾适合做**应试英语的「读 + 词 + 刷题」**，配合录音能力后可以做**听力跟读与口语评测**；
> 不适合做**重口语对话/真人语伴**这类需要实时语音链路的功能。
>
> 本文回答一个问题：**要做出完整的英语学习功能，插件具体要提供什么。

## 1. 现有基础（builtin/english 已跑通）

| 能力 | 实现位置 | 状态 |
|---|---|---|
| 英文题自动挂朗读按钮（浏览器 TTS） | `question.presented` → `extensions.audio` | ✅ |
| 题干抽生词（≤4 个）挂 chip + 发音 | `_keywords()` → `extensions.words` | ✅ |
| 查词（单个/批量） | `/dict`、`/dict/batch` | ✅ |
| 英语卷子（卷面 + 听力音频 + 做题） | `papers.py`、`/papers/{id}/audio` | ✅ |
| Tina 工具：查词、列卷子 | `english_lookup_word`、`english_list_english_papers` | ✅ |
| 英语题讲法 | `prompt_section` | ✅ |

缺的都是**数据模型**（词汇不是一等公民、听力没有时间轴）和**原生能力**（录音）。

## 2. 子技能 → 需要谁提供什么

| 子技能 | 客户端/主程序要给 | 插件要提供 | 现在能做的部分 |
|---|---|---|---|
| **阅读理解** | 文档、分段、Tina 讲解（已有） | 行内术语标注、长难句拆解 prompt、生词一键收藏 | ✅ 可直接做 |
| **词汇** | A1 数据同步、词汇渲染 | 生词本、间隔重复调度、词根词缀、例句 | ⚠️ A1 之后 |
| **刷题** | B1 上传源、B2 解析器、A2 题型、B4 入库前钩子 | 真题卷解析、听力音频绑定、按年份组卷 | ⚠️ 需插入点 |
| **写作** | B3 判题器、D2 提示词槽位 | 评分标准、逐句批改、范文对比 | ⚠️ 需插入点 |
| **听力** | 音频播放（已有）、**音频时间轴**、录音（M1） | 逐句切分、跟读对比、听写批改 | ⚠️ 需时间轴 |
| **口语** | **录音 M1**、麦克风权限 | 调 ASR/评测 API、评分报告、错音清单 | ⚠️ 需 M1 |

## 3. 插件拆分与各自的功能清单

### 3.1 `english-core`（现有，继续演进）

**职责**：查词、发音、生词抽取——所有英语插件的公共底座。

| 类型 | 功能 |
|---|---|
| 路由 | `GET /dict?word=` 查词；`POST /dict/batch` 批量；`GET /dict/suggest?prefix=` 联想 |
| 工具 | `lookup_word`（Tina 调用）、`explain_sentence`（讲长难句） |
| 钩子 | `question.presented`：英文题挂 `audio` + `words` |
| 扩展 | `extensions.english = {audio:[], words:[], dict?:{}}` |
| 数据 | 词库本体（`dict.py` 内置 + `data_dir` 扩展词库）；用户自定义词条写 `api.data("custom_words")` |
| 设置 | 生词数量上限、是否自动发音、发音口音（en-US/en-GB） |
| 依赖 | 无（已有） |

**验收**：英文题出现时，题干可朗读、生词可点击听音、Tina 能查词。

### 3.2 `english-wordbook`（A1 之后）

**职责**：生词本 + 间隔重复。

| 类型 | 功能 |
|---|---|
| 页面 | 单词本（列表/分组/复习）📋 C2 |
| 路由 | `GET /words`、`POST /words/{word}/add`、`POST /words/{word}/review` |
| 工具 | `wordbook_today`（今天该复习哪些）、`wordbook_add` |
| 数据 | `api.data("words", word)` = `{meaning, phonetic, audio, source_doc, source_question, wrong_count, ease, interval_days, next_review_at, last_review_at}` |
| 调度 | SM-2 简化版：答对 `interval *= ease`，答错重置 1 天 |
| 扩展 | `question.presented`：题干里命中生词本的词，加 `starred: true` 标记 |
| 设置 | 每日新词上限、复习上限、是否自动发音 |
| 依赖 | A1、C2、C3 |

**验收**：平板收藏 20 个词 → 电脑打开同一题，这些词带释义与「已收藏」标记；复习 3 天后间隔正确变化。

### 3.3 `english-papers`（B1/B2/A2/B4 之后）

**职责**：真题卷解析、听力绑定、按年份组卷。

| 类型 | 功能 |
|---|---|
| 上传源 | `english_paper`：接受 PDF + 听力音频（多文件） |
| 解析器 | 按「Part A / Section I / 1. 2. 3.」切题；识别题干/选项/答案表 |
| 入库前钩子 | `question.generated`：给每道题补 `question_type`（listening/reading/cloze/writing）、`paper_id`、`question_no` |
| 听力绑定 | `paper.parsed`：音频切段 → `listening_segment(paper_id, question_no, start_ms, end_ms)` |
| 路由 | `GET /papers?year=&type=`、`POST /papers/{id}/start`、`GET /papers/{id}/answer-sheet` |
| 扩展 | `extensions.paper = {year, type, sections, listening: [{no, start_ms, end_ms}]}` |
| 数据 | `api.data("papers")` 索引（远端已有题时只存关联） |
| 设置 | 默认年份范围、是否自动跳过已做过的卷 |
| 依赖 | B1、B2、A2、B4、A3 |

**验收**：上传一份真题 PDF + 听力 MP3 → 自动切成 40 题并绑定听力段落 → 能按年份刷整套 → 错题能回到卷面原文。

### 3.4 `english-writing`（B3/D2 之后）

**职责**：作文批改。

| 类型 | 功能 |
|---|---|
| 判题器 | `question_type="writing"` 的 grader：按评分标准（内容/结构/语言/字数）打分 |
| 提示词 | `api.prompt(target="quiz.grade", slot="domain")`：注入评分细则与扣分项 |
| 路由 | `POST /writing/grade`、`GET /writing/{id}/report` |
| 工具 | `writing_feedback`（Tina 解释扣分点） |
| 数据 | `api.data("essays")` = `{question_id, text, score, subscores, corrections, created_at}` |
| 扩展 | `extensions.english.writing = {score, corrections:[{span, suggestion, reason}]}` |
| 设置 | 评分标准选择（考研/四六级/雅思）、是否逐句批改 |
| 依赖 | B3、D2、A1 |

**验收**：提交一篇作文 → 得到总分 + 分项 + 逐句修改建议 → 建议能在原文里高亮。

### 3.5 `english-speaking`（M1 之后）

**职责**：口语评测与跟读。

| 类型 | 功能 |
|---|---|
| 录音 | `api.media.record(max_seconds=60)` 拿 WAV |
| 评测 | 调外部 ASR/评测 API（讯飞/腾讯云），返回 `{pronunciation, fluency, integrity, rhythm, words:[{word, score, phoneme_errors}]}` |
| 路由 | `POST /speaking/assess`、`GET /speaking/history` |
| 工具 | `speaking_tip`（针对错音给练习建议） |
| 数据 | `api.data("speaking")` = `{clip_id, ref_text, scores, weak_words, created_at}`；**原始音频不传云端** |
| 扩展 | `extensions.audio` + `extensions.english.speaking = {ref_text, scores}` |
| 设置 | 评测服务商、每日免费次数、是否保留录音 |
| 依赖 | M1、A1、network |

**验收**：跟读一句 → 得到 4 项分数 + 错音词 → 弱项进生词本。

## 4. 需要补的数据模型

| 模型 | 字段 | 用途 |
|---|---|---|
| `word`（或 `api.data("words")`） | `word, meaning, phonetic, audio, ease, interval_days, next_review_at` | SRS 复习 |
| `listening_segment` | `paper_id, question_no, start_ms, end_ms` | 逐句精听/跟读 |
| `writing_report` | `essay, score, subscores, corrections[]` | 作文批改 |
| `speaking_score` | `ref_text, scores{}, weak_words[]` | 口语评测 |

前三个都能用 `api.data` 实现，**不需要主程序加表**；只有 `listening_segment` 需要和卷子实体关联，建议放在 `api.data("listening")` 里按 `paper_id` 分 namespace。

## 5. 隐私、成本、离线

| 项 | 约定 |
|---|---|
| 录音 | 首次必须用户确认；原始音频只存本地，默认 7 天清理；不传云端 |
| 未成年人 | 录音功能需监护人提示；不对外分享 |
| ASR 成本 | 免费 N 次/天（可配置）；同一段音频不重复评测（按文本+音频哈希缓存） |
| 离线 | 录音可离线缓存，标「待评分」；联网后批量评测 |
| 隐私声明 | manifest `data_usage` 声明采集音频+文本、用途、保留期 |

## 6. 分期

| 期 | 内容 | 前置 |
|---|---|---|
| 第一批 | `english-core`（现有）+ 生词本地收藏（`data_dir`） | 无 |
| 第二批 | `english-wordbook`（跨端） | A1 |
| 第三批 | `english-papers`（真题卷 + 听力时间轴） | B1/B2/A2/B4 |
| 第四批 | `english-writing` | B3/D2 |
| 第五批 | `english-speaking`（录音 + 评测） | M1 |

## 7. 一句话判断

**英语是知拾最该做的一个学科插件**：主循环（资料→题→讲）天然贴合阅读和刷题，
补上 A1 就能做词汇闭环，补上录音就能做口语。
但它不是"一个插件"，而是**五个插件组成的套件**——先做 core 和 wordbook，别一上来做全套。
