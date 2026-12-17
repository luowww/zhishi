"""学习路径 Agent：每文档一个独立 Agent，异步流式生成学习路径。

流程：
1. 文档向量化完成后触发
2. 独立 Agent（工具隔离：每个文档自己的 Tools 实例，见 tools/learning_path_tools）
3. 使用 apredict() 异步流式消费全部 chunk
4. on_turn_end 兜底：无结构化输出则标记 failed
5. 并发受 max_concurrency 限制（超出排队）
"""

from __future__ import annotations

import asyncio
import json
import logging
import weakref
from typing import Optional

from ..core.config import config
from ..core.database import SessionLocal
from ..core.llm import LONG_OUTPUT_MAX_TOKENS, create_agent
from ..models import DocumentLearningPath
from ..plugins.agent_tools import plugin_agent_kwargs
from ..tools.learning_path_tools import (
    SEARCH_TOOL_NAME,
    SUBMIT_TOOL_NAME,
    build_learning_path_tools,
    ensure_chapter_ids,
    get_generated_path,
    sanitize_chapter_pages,
)

logger = logging.getLogger(__name__)

#: 喂给模型的页数上限（目录区 + 封面，见 pick_front_pages）
_FRONT_PAGE_LIMIT = 8

PROMPT = """你是知识整理专家。给定一本书/文档的前几页内容和检索工具，找出这本书的目录结构和学习顺序。

请分析文档的开头部分（通常是目录/前言），梳理出：
1. 文档标题
2. 章节结构（chapters）：每章的标题、顺序、核心知识标签 key_points，以及**页码范围**

key_points 的硬性要求（它会被当作知识点 tag 使用，必须是短标签，不是句子）：
- 每项 2~10 个字，名词或名词短语，例如「唯物论」「剩余价值理论」「社会基本矛盾」
- 每章 3~6 个，覆盖该章最核心的概念
- 禁止照抄章标题；禁止页码（如 p.1）、题型（如选择题）、「本部分 / 含…」这类描述
- 章标题括号里的并列概念要拆成多个独立标签
- 示例：章标题「世界的物质性及发展规律（唯物论、辩证法、物质与意识、时空观）」
  → key_points: ["世界的物质性", "发展规律", "唯物论", "辩证法", "物质与意识", "时空观"]

页码范围 start_page / end_page 怎么给（**必须查，不许猜**）：
- 对每一章，先调用 `{search_tool}("章节标题")` 在全书正文里定位它出现在哪几页；
  这个工具按字面匹配，返回「第 N 页 + 该页片段」，比向量检索准。
- `start_page` 取命中的**第一页**；如果命中的页明显是目录页（一页里列了好几章），
  跳过它，取正文里第一次出现的那一页。
- `end_page` = 下一章 `start_page` - 1；最后一章取全书末页（工具会告诉你总页数）。
- **查不到就把 start_page / end_page 都留空**（或者整条不写），绝对不要凭感觉填一个数字。
  页码填错比不填更糟：下游会按它切章节、挂题目。

最终调用 {submit_tool} 工具提交结构化结果。
如果你找不到目录，就根据开头内容合理推断章节划分。

只调用 {submit_tool} 一次并提交完整结果。"""


async def generate_learning_path(document_id: str) -> dict:
    """为单个文档生成学习路径（独立 Agent + 异步流式）。

    返回: {"status": "generated"|"failed", "path": {...} | None}
    """
    db = SessionLocal()
    try:
        record = db.query(DocumentLearningPath).filter(
            DocumentLearningPath.document_id == document_id
        ).first()
        if record is None:
            record = DocumentLearningPath(document_id=document_id, status="pending")
            db.add(record)
            db.commit()
    finally:
        db.close()

    from ..core.storage import storage
    from ..tools.learning_path_tools import pick_front_pages, printed_page_span

    page_texts: list[tuple[int, str]] = []
    for num, page_path in storage.list_pages(document_id):
        try:
            page_texts.append((int(num), page_path.read_text(encoding="utf-8")))
        except OSError:
            continue

    # 喂「目录页 + 封面」而不是死磕前 8 页：完整教材的目录常在 3~15 页，
    # 前面还夹着封面/版权/序言，固定 [:8] 容易把目录切掉，模型只能列前几章。
    picked = set(pick_front_pages(page_texts, limit=_FRONT_PAGE_LIMIT))
    front_pages = "\n\n".join(text for num, text in page_texts if num in picked)

    # 摘录识别：目录点线里的印刷页码远大于实际页数 → 这只是整本书的节选。
    printed_max = printed_page_span(page_texts)
    total_pages = len(page_texts)
    excerpt_hint = ""
    if printed_max and total_pages and printed_max > total_pages * 1.5:
        excerpt_hint = (
            f"\n\n注意：这份 PDF 只有 {total_pages} 页，但目录里的页码最大到印刷页 "
            f"{printed_max} —— 说明它是整本书的**摘录/节选**。这种文档：\n"
            "- chapters 只列摘录里**真实出现**的章节，不要照抄全书目录；\n"
            "- 目录上写的页码是**整本书的印刷页码**，不能直接抄；\n"
            f"- 但 `{SEARCH_TOOL_NAME}` 返回的是**本 PDF 的页码**，能搜到就照常填 "
            "start_page / end_page；搜不到再留空。"
        )

    tools = build_learning_path_tools(document_id)
    agent = create_agent(
        # 提示词里必须用**模型真正看到的工具名**（tina 会加组名前缀）
        system_prompt=PROMPT.format(
            search_tool=SEARCH_TOOL_NAME, submit_tool=SUBMIT_TOOL_NAME
        ),
        max_tokens=LONG_OUTPUT_MAX_TOKENS,
        # 目录编排 Agent 最怕被多余工具干扰，插件工具默认不注入
        **plugin_agent_kwargs(tools),
    )

    instruction = (
        f"文档ID: {document_id}\n以下是文档开头内容（前几页）：\n\n"
        f"{front_pages or '（无可提供的前几页，请用检索工具了解内容）'}"
        f"{excerpt_hint}"
    )

    produced = {"ok": False}

    def _check_output():
        if get_generated_path(document_id) is not None:
            produced["ok"] = True

    agent.add_on_turn_end_handler(_check_output)

    def _mark(status: str) -> None:
        db = SessionLocal()
        try:
            rec = db.query(DocumentLearningPath).filter(
                DocumentLearningPath.document_id == document_id
            ).first()
            if rec:
                rec.status = status
                db.commit()
        finally:
            db.close()

    try:
        # 异步流式消费全部 chunk（托管流式）：apredict 返回 async generator，直接 async for 迭代
        async for _chunk in agent.apredict(instruction):
            pass

        path = get_generated_path(document_id)
        if path is not None:
            _mark("generated")
            db = SessionLocal()
            try:
                rec = db.query(DocumentLearningPath).filter(
                    DocumentLearningPath.document_id == document_id
                ).first()
                if rec:
                    previous = None
                    if rec.path_json:
                        try:
                            parsed = json.loads(rec.path_json)
                            if isinstance(parsed, dict):
                                previous = parsed
                        except json.JSONDecodeError:
                            previous = None
                    ensure_chapter_ids(path, previous)

                    # 页码校验：模型编的页码一律按规则丢掉（越界 / 不递增 / 重叠 / 跨度离谱）
                    from ..core.storage import storage as _storage

                    total_pages = len(list(_storage.list_pages(document_id)))

                    # 模型基本不填页码（实测 50 份目录 0 章有值），先用标题匹配补上，
                    # 再走 sanitize 校验 —— 代码算的也可能命中索引页，规则一样要过。
                    try:
                        from ..tools.learning_path_tools import fill_chapter_pages

                        filled = fill_chapter_pages(document_id, path)
                        if filled:
                            logger.info(
                                "学习路径：按标题匹配补了 %d 章页码 doc=%s",
                                filled,
                                document_id,
                            )
                    except Exception:
                        logger.warning(
                            "学习路径：补算章节页码失败 doc=%s（不影响目录本身）",
                            document_id,
                            exc_info=True,
                        )

                    dropped = sanitize_chapter_pages(path, total_pages)
                    if dropped:
                        logger.info(
                            "学习路径：丢掉 %d 章的非法页码 doc=%s：%s",
                            len(dropped),
                            document_id,
                            "、".join(dropped[:5]),
                        )

                    rec.path_json = json.dumps(path, ensure_ascii=False)
                    rec.model = "deepseek-v4-flash"
                    db.commit()
                    # 目录结构要同步：另一台设备的资料页靠它渲染章节/知识点
                    try:
                        from ..services.sync import sync_service

                        sync_service.enqueue(
                            db,
                            "document_learning_paths",
                            rec.id,
                            "upsert",
                            {
                                "id": rec.id,
                                "document_id": rec.document_id,
                                "path_json": rec.path_json,
                                "status": rec.status,
                                "model": rec.model,
                                "created_at": (
                                    rec.created_at.isoformat() if rec.created_at else None
                                ),
                                "updated_at": (
                                    rec.updated_at.isoformat() if rec.updated_at else None
                                ),
                            },
                        )
                    except Exception:  # noqa: BLE001
                        logger.warning("enqueue document_learning_paths 失败", exc_info=True)

                    # 目录变了，云端那份也要跟着更新（读侧走远端）
                    try:
                        from ..services.cloud_import import upload_document
                        from ..services.sync import _access_token

                        uploaded = upload_document(db, document_id, _access_token(db))
                        if uploaded.get("ok"):
                            logger.info(
                                "目录已同步到云端 doc=%s chapters=%s",
                                document_id,
                                uploaded.get("toc_chapters"),
                            )
                    except Exception:  # noqa: BLE001 - 上传失败不影响本地目录
                        logger.warning("目录上传云端失败 doc=%s", document_id, exc_info=True)

                    # 题目 chapter_id 迁移到新目录（不迁的话老题全变孤儿）
                    try:
                        from ..services.kb import migrate_question_chapters

                        stats = migrate_question_chapters(db, document_id, previous, path)
                        if stats["updated"]:
                            logger.info(
                                "学习路径：题目章节已迁移 doc=%s %s", document_id, stats
                            )
                    except Exception:
                        logger.warning(
                            "学习路径：题目章节迁移失败 doc=%s（不影响目录本身）",
                            document_id,
                            exc_info=True,
                        )

                    # 学习计划也迁（否则工作台会显示「这一章没有计划」，进度像丢了）
                    try:
                        from ..services.kb import migrate_study_plans

                        plan_stats = migrate_study_plans(db, document_id, previous, path)
                        if plan_stats["updated"]:
                            logger.info(
                                "学习路径：学习计划章节已迁移 doc=%s %s",
                                document_id,
                                plan_stats,
                            )
                    except Exception:
                        logger.warning(
                            "学习路径：学习计划迁移失败 doc=%s（不影响目录本身）",
                            document_id,
                            exc_info=True,
                        )
            finally:
                db.close()
            return {"status": "generated", "path": path}

        _mark("failed")
        return {"status": "failed", "path": None}
    except Exception as e:
        logger.warning("学习路径生成失败 doc=%s: %s", document_id, e)
        _mark("failed")
        return {"status": "failed", "path": None}


# ---- 并发调度 ----

# 每个事件循环一个信号量：后台线程用 asyncio.run 新建循环，复用同一个
# asyncio.Semaphore 会跨循环，报 “attached to a different loop”。
_semaphores: "weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Semaphore]" = (
    weakref.WeakKeyDictionary()
)
_pending: set[str] = set()
_tasks: set[asyncio.Task] = set()


def _get_semaphore() -> asyncio.Semaphore:
    loop = asyncio.get_running_loop()
    sem = _semaphores.get(loop)
    if sem is None:
        sem = asyncio.Semaphore(max(1, config.max_concurrency))
        _semaphores[loop] = sem
    return sem


async def run_learning_path(document_id: str) -> dict:
    """受并发限制地生成一次学习路径（真正干活的协程）。"""
    _pending.add(document_id)
    try:
        async with _get_semaphore():
            return await generate_learning_path(document_id)
    finally:
        _pending.discard(document_id)


def schedule_learning_path(document_id: str) -> Optional[asyncio.Task]:
    """触发后台生成学习路径。

    - 在事件循环内调用（FastAPI 接口）：挂成后台 task 立即返回；
    - 在普通线程里调用（解析完成回调）：用 asyncio.run 在本次调用内跑完。

    旧实现在线程里 `asyncio.run(schedule_learning_path(...))`：schedule 返回的是
    create_task 出来的 task，asyncio.run 见主协程结束就取消所有未完成 task 并关循环，
    导致生成刚开始就被取消。现在线程分支直接 run 整个生成协程。
    """
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        asyncio.run(run_learning_path(document_id))
        return None

    task = loop.create_task(run_learning_path(document_id))
    # 保存强引用，否则 task 可能在跑完前被 GC
    _tasks.add(task)
    task.add_done_callback(_tasks.discard)
    return task
