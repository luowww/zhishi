# 知拾云端化架构（当前实现）

> 目标：**本机只负责计算，数据存在云端、读也从云端来**。
> 客户端（安卓 APK / Windows 桌面 / 浏览器界面）共用同一份代码，天然多端一致。

## 1. 总体数据流

```
上传资料 → 本机解析 / OCR / 出题 / 排目录
        → 结果一次性上传到 zhixu（import-* 接口）
        → 任何端打开页面 → 直接调 zhixu 读接口
```

不再依赖「本地 SQLite 当数据源 + 双向同步」。

## 2. 各数据域的实现状态

| 数据 | 写入 | 读取 | 云端存储 |
|---|---|---|---|
| 资料（documents） | 解析完成自动上传 | 云优先 | zhixu `documents` |
| 分段（segments） | 同上 | 云优先 | `document_segments` |
| 书本目录（toc） | 生成/重新提取后上传 | 云优先 | `document_tocs` |
| 封面 | 解析时上传缩略图 PNG | 本地缺失时回源云端并缓存 | `documents.thumbnail_data` |
| 题目 | 出题完成后自动上传 | 云优先 | `global_questions` + `question_provenance` + `user_question_refs` |
| 笔记 | 增删改后推送 | 云优先 | `client`/`user_notes` 经 `import-notes` |
| 目标 | 保存后推送 | 云优先 | `goals`（按用户唯一活跃目标） |
| 今日任务 | 生成后推送 | 云优先 | `daily_tasks`（`client_id` 幂等） |
| 聊天 | 写本地后入队推送 | 云优先 + 增量刷新 | `client_snapshots`（chat_sessions/messages） |
| 做题记录 | 判题后推送 | 学习历史页合并云端 | `client_quiz_answers` |
| 学习计划 | 生成/更新后推送 | 工作台以云端为准 | `client_study_plans` |
| 学习进度 | 每次变更后推送 | 工作台以云端为准 | `client_study_plan_progress` |

未接入云端的：学习分析页的聚合统计（仍按本地数据计算）、插件数据、向量索引（本地）。

## 3. 设备与登录

- zhixu `auth_sessions` 记录 `device_id` / `platform` / `last_seen_at`
- 平台由**后端进程**决定：APK = `android`，桌面 = `desktop`
  （浏览器打开的是同一个本地客户端界面，属于 desktop，不是独立端）
- 限额：安卓 2（平板+手机）、桌面 1；超出踢掉该平台最旧会话
- 被踢后：客户端下一次云端请求收到 401/403 → 标记 `revoked`
  → 界面提示「你已经在其他地方登录了，请重新登录」→ 登出

## 4. 同步与重试

- 写入：本机写库后进 outbox / 直接推送；推送失败只记日志，不阻塞业务
- 登录后：`bootstrap` 拉全量 + 一次性补推历史（全新设备跳过补推）
- 推送：3 秒防抖 → 单次 100 条；登录时 `drain_outbox` 循环推空
- 拉取：按 `server_ts` 增量；`has_more` 时续批，续批用**精确 server_time** 作游标

## 5. 已知限制

1. **封面只能由持有原件的设备生成**：同步过来的书没有原件，无法补封面
2. 学习分析页的聚合统计仍在本地计算（数据来自云端拉取，但口径本地）
3. 旧快照同步（`client_snapshots` 的 pull/push 与游标）仍在运行，
   聊天仍走这条路径；其它域已改用业务接口
4. 首次登录会把云端全量拉到本地（数据大时较慢），尚未做按需拉取

## 6. 关键接口（zhixu）

```
POST /kb/import-parsed        资料 + 分段 + 目录
POST /kb/import-questions     题目（含可见性 refs）
POST /kb/import-notes         笔记
POST /kb/import-goal          目标
POST /kb/import-tasks         今日任务（client_id 幂等）
POST /kb/import-progress      做题记录 + 学习计划 + 进度
POST /kb/documents/{id}/thumbnail  封面 PNG
GET  /kb/client-progress      读上述三类进度数据
GET  /kb/documents/...        列表 / 分段 / 目录 / 封面
```

## 7. 本地验证方式

三个端同时登录同一账号、各自独立数据目录：

```
平板 APK        adb forward tcp:17790 tcp:17777
桌面/实例1       127.0.0.1:17780
实例2           127.0.0.1:17781
```

验收脚本（`logs/_acceptance.py`）覆盖：资料集合一致、分段/目录/题目一致、
封面可取、笔记增删跨端、目标跨端、任务一致、聊天条数一致。
