# 已知问题登记（preview, 2026-12-13）

> 独立审查 + 当前开发状态汇总。P0/P1 已修；下列为**尚未修复或待确认**的问题。
> 修复后在对应行标 `已修复`，不要直接删除，方便回归。

## 高优先级 / 待修

| ID | 级别 | 位置 | 问题 | 影响 | 状态 |
|---|---|---|---|---|---|
| P2-1 | P2 | `backend/src/api/kb.py:65`、`backend/src/api/parse.py:28,123`、`backend/src/services/parser.py` zip 解包 | 上传/预览/zip 导入仍有全量 `await file.read()`；zip 解压无总大小/文件数上限 | 大文件或 zip 炸弹可 OOM 整个后端；安卓同代码风险更高 | 待修 |
| P2-2 | P2 | `backend/src/api/storage.py:69-79`、`frontend/src/components/layout/StorageDialog.tsx` | 存储对话框逐份资料同步查云端，单次 8s 超时 | 文档多时打开卡死/超时 | 待修 |
| P2-3 | P2 | `backend/src/services/asr.py:24-27,92-138` | ASR 模型从明文 HTTP 下载，无哈希/签名 | 中间人可投毒模型/转写结果 | 待修 |
| P2-4 | P2 | `backend/src/services/exam_answer_key.py:95-160`、`api/exam_papers.py:230-243` | 答案导入按标题猜固定题号起点（26/36/46/1），命中即覆盖答案 | 排版不同会整体错位并污染共享题库 | 待修 |
| P2-5 | P2 | `backend/src/api/exam_papers.py:287-317` | 单部分判分分母 `len(qids)` 包含已不存在题目 | 分数偏低、details 与 total 不一致 | 待修 |
| P2-6 | P2 | `backend/src/services/gateway_key_refresher.py` | 独立 SQLite engine 直写，未设 busy_timeout；`_write_key` 无 WHERE 全表 UPDATE；时间戳可能卡住 | 并发/锁时 key 续期失败，AI 暂时不可用 | 待修 |
| P2-7 | P2 | `backend/src/services/sync.py:633-638,1134-1149` | 删除墓碑绕过 LWW 时间戳比较 | 旧设备删除可能覆盖新编辑 | 待确认产品策略 |
| P2-8 | P2 | `backend/src/core/database.py:714-747` | 每次切库清理重复答题记录，只保留最大 rowid | 多端作答历史可能丢失 | 待修 |

## 中低优先级 / 观察

| ID | 级别 | 位置 | 问题 | 状态 |
|---|---|---|---|---|
| P3-1 | P3 | `backend/src/api/auth.py:456-481`、`main.py` | 免鉴权状态接口泄露 email/nickname/key 前缀 | 待修 |
| P3-2 | P3 | `backend/src/api/system.py` 设置页 | 本地 tina.env key 仍可通过旧 API 写入，但运行时已不使用；文档已改为 no-fallback | 待清理 |
| P3-3 | P3 | `backend/src/services/ocr`/网关 | 长任务失败提示与重试文案仍不完整 | 待整理 |
| P3-4 | P3 | `backend/src/services/asr.py` | ASR 运行时依赖与安卓端模型缓存路径需再核验 | 待测 |
| P3-5 | P3 | 试卷提取 | Section C 等部分仍可能漏抽；已有题干修复接口 | 待补 |

## 已修复（本轮）

- P0：公开 `device-session` 免密登录 → 已要求有效本地会话；
- P0：插件 ID `..` 目录穿越删 storage → 已加白名单 + resolve 边界校验；
- P1：退出登录不清凭据/不切匿名库 → 已清会话、凭据、key 线程并切回匿名；
- P1：无网关 Key 时裸 500 → 改为 503 `LLM_NOT_READY`，聊天写消息前预检；
- P1：全局切库无保护 → 已有其他账号会话时拒绝切换账号；
- P1：匿名 storage 复制失败仍清源 → 复制不完整时跳过清理。

## 测试备注

- 本轮只做了针对性验证（登录/退出、device-session、路径穿越、key 过期续期、LLM 调用），未跑完整测试套件；
- 安卓端尚未重新打包，上传 OOM 修完后需要单独回归。
