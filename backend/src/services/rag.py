"""本地 RAG：Chroma 向量化 + 检索（Android 上换成 SQLite FTS5）。

ChromaStore 持有 chroma client 与 embedding 模型，检索方法直接注册为
tina 工具（tools 属性），供 Agent 使用——领域对象的工具是其天然成员。

Android（Chaquopy）装不了 chromadb（Rust 扩展）和 fastembed（ONNX），所以
那里换成 FtsVectorStore：同一个 SQLite 里的 FTS5 全文索引 + bigram 切词。
两者接口一致，模块级单例统一叫 chroma_store，上层代码不用区分平台。
"""

from __future__ import annotations

import json
import logging
import os
import re
import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from tina import Tools

from ..core.config import config
from ..core.paths import is_android

logger = logging.getLogger(__name__)

_COLLECTION_PREFIX = "doc_"
# 长期记忆的 collection 前缀（与文档索引分开，避免被 search_documents 扫到）
_MEMORY_PREFIX = "mem_"

# FTS5 的 chunk 大小（约 500 字/块，块间重叠 80 字，跨块的知识点不至于被切断）
_FTS_CHUNK_SIZE = 500
_FTS_CHUNK_OVERLAP = 80
# SQLite 默认单条语句最多 999 个参数，document_ids 过滤留点余量
_MAX_IN_PARAMS = 900
# bigram 切词时英文/数字的「词」边界（下划线算词内字符）
_ASCII_WORD_RE = re.compile(r"[A-Za-z0-9_]+")

# fastembed/ONNX 推理的批大小。fastembed 默认 256，而注意力矩阵是
# batch × heads × seq² —— 实测 340 页的书导入峰值 6.9GB，压到 16 后降到几百 MB。
# 可用 ZHISHI_EMBED_BATCH 覆盖（大机器想要更快可以调大）。
_EMBED_BATCH = max(1, int(os.environ.get("ZHISHI_EMBED_BATCH") or 16))


class ChromaStore:
    """本地向量库：索引 / 检索，并暴露检索工具给 Agent。"""

    def __init__(self) -> None:
        self._client = None
        self._embedding_fn = None
        self._lock = threading.Lock()
        self.tools = Tools(name="chroma")
        self._register_tools()

    # ---- 基础设施 ----

    def _get_client(self):
        if self._client is None:
            import chromadb

            persist_dir = str((config.storage_dir / "chroma").resolve())
            self._client = chromadb.PersistentClient(path=persist_dir)
        return self._client

    def _reset_client(self) -> None:
        self._client = None

    def _get_embedding_fn(self):
        if self._embedding_fn is None:
            import os
            import time as _time
            from pathlib import Path

            from fastembed import TextEmbedding

            model_id = "BAAI/bge-small-zh-v1.5"
            # 持久化缓存（默认 temp 目录会被清理）；模型约 100MB
            cache_dir = str(Path.home() / ".cache" / "zhishi" / "fastembed")

            def _load() -> "TextEmbedding":
                return TextEmbedding(model_id, cache_dir=cache_dir)

            t0 = _time.time()
            try:
                model = _load()
                source = "cache"
            except Exception as e:
                # 国内直连 huggingface 常失败：兜底走镜像再试一次
                logger.warning("嵌入模型加载失败，改用 HF 镜像重试 %s: %s", model_id, e)
                os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
                model = _load()
                source = "mirror"
            elapsed_ms = int((_time.time() - t0) * 1000)
            logger.info("嵌入模型就绪(ONNX/fastembed) source=%s elapsed_ms=%s", source, elapsed_ms)

            def _embed(texts):
                items = [t if isinstance(t, str) else str(t) for t in texts]
                out = []
                # 必须显式传 batch_size：fastembed 默认 256，ONNX 的注意力矩阵
                # 会随 batch 线性放大（256×12×512²×4B ≈ 3.2GB），是导入 OOM 的主因
                for v in model.embed(items, batch_size=_EMBED_BATCH):
                    out.append(v.tolist() if hasattr(v, "tolist") else list(v))
                return out

            self._embedding_fn = _embed
        return self._embedding_fn

    def _collection_name(self, doc_id: str) -> str:
        return f"{_COLLECTION_PREFIX}{doc_id}"

    # ---- 索引 ----

    def index_document(self, doc_id: str, text: str, *, batch_size: int = 256) -> int:
        """向量化文档（分批写入 chroma）。返回 chunk 数。

        为什么要分批（实测：3000 chunk / 768 维，假 embedding 但形态同 v.tolist()）：
        - 一次性 embed 全部：增量峰值 170MB、2.9s；
        - batch=64 ：76MB、11.6s（省内存，但 chroma 每批的固定开销把时间拖了 4 倍）；
        - batch=256：83MB、4.8s  ← 取这个平衡；
        - batch=512：90MB、3.6s。
        峰值 ≈ batch × 768 × 装箱 float（约 24KB/条），所以 batch 越大内存越高。

        另一个副作用：chroma 单次 add 上限 5461 条，旧实现超过就直接抛 InternalError，
        被调用方的 except 吞掉、只留一行 warning —— 向量库静默为空。分批后大书
        （实测 10589 chunk）也能正常写入。
        """
        chunks = _chunk_text(text)
        if not chunks:
            return 0
        size = max(1, int(batch_size))
        with self._lock:
            client = self._get_client()
            try:
                client.delete_collection(self._collection_name(doc_id))
            except Exception:
                pass

            collection = client.get_or_create_collection(
                self._collection_name(doc_id),
                embedding_function=None,  # 手动提供 embedding
            )
            ids = [f"{doc_id}_{i}" for i in range(len(chunks))]
            embed = self._get_embedding_fn()
            for start in range(0, len(chunks), size):
                part = chunks[start : start + size]
                collection.add(
                    ids=ids[start : start + size],
                    documents=part,
                    embeddings=embed(part),
                )
            return len(chunks)

    def delete_document_index(self, doc_id: str) -> None:
        with self._lock:
            try:
                self._get_client().delete_collection(self._collection_name(doc_id))
            except Exception:
                pass

    # ---- 检索（供代码直接调用） ----

    def search_document(
        self,
        doc_id: str,
        query: str,
        top_k: int = 5,
        max_chars: int = 800,
    ) -> list[dict]:
        """检索单文档，返回 [{text, distance}]。"""
        with self._lock:
            return self._search_document_unlocked(doc_id, query, top_k, max_chars)

    def _search_document_unlocked(
        self,
        doc_id: str,
        query: str,
        top_k: int,
        max_chars: int,
    ) -> list[dict]:
        client = self._get_client()
        try:
            collection = client.get_collection(self._collection_name(doc_id))
        except Exception:
            return []

        q_vec = self._get_embedding_fn()([query])
        result = collection.query(query_embeddings=q_vec, n_results=top_k)
        texts = result.get("documents", [[]])[0] or []
        distances = result.get("distances", [[]])[0] or []
        return [
            {"text": _truncate(t, max_chars), "distance": d}
            for t, d in zip(texts, distances)
        ]

    def search_documents(
        self,
        query: str,
        top_k: int = 5,
        document_ids: list[str] | None = None,
        max_chars: int = 500,
    ) -> list[dict]:
        """
        跨指定文档检索，返回 [{document_id, text, distance}]。
        Args:
            query:检索的字符串
            top_k:返回最大结果数
            document_ids:文档id，为 None 时检索全部文档；否则只检索指定文档。
        """
        with self._lock:
            try:
                return self._search_documents_unlocked(query, top_k, document_ids, max_chars)
            except Exception as e:
                logger.warning("chroma 检索失败，重置客户端后重试: %s", e)
                self._reset_client()
                return self._search_documents_unlocked(query, top_k, document_ids, max_chars)

    def _search_documents_unlocked(
        self,
        query: str,
        top_k: int,
        document_ids: list[str] | None,
        max_chars: int,
    ) -> list[dict]:
        client = self._get_client()
        q_vec = self._get_embedding_fn()([query])

        if document_ids is not None:
            collections = [(self._collection_name(did), did) for did in document_ids]
        else:
            collections = []
            for col in client.list_collections():
                name = col.name if hasattr(col, "name") else str(col)
                if not name.startswith(_COLLECTION_PREFIX):
                    continue
                collections.append((name, name[len(_COLLECTION_PREFIX):]))

        results: list[dict] = []
        for col_name, doc_id in collections:
            try:
                r = client.get_collection(col_name).query(query_embeddings=q_vec, n_results=top_k)
                texts = r.get("documents", [[]])[0] or []
                dists = r.get("distances", [[]])[0] or []
                for t, d in zip(texts, dists):
                    results.append({
                        "document_id": doc_id,
                        "text": _truncate(t, max_chars),
                        "distance": d,
                    })
            except Exception:
                continue

        results.sort(key=lambda x: x["distance"])
        return results[:top_k]

    # ---- 长期记忆（Tina 记住用户说过的事，按向量检索召回） ----

    def _memory_collection_name(self, user_id: int) -> str:
        return f"{_MEMORY_PREFIX}{user_id}"

    def add_memory(
        self,
        user_id: int,
        text: str,
        *,
        metadata: Optional[dict] = None,
    ) -> str:
        """把一条记忆写进向量库，返回 memory_id（失败返回空串）。"""
        import uuid as _uuid

        content = (text or "").strip()
        if not content:
            return ""
        mid = _uuid.uuid4().hex
        # chroma 的 metadata 只收标量，None/嵌套结构先过滤掉
        meta = {
            k: v
            for k, v in (metadata or {}).items()
            if isinstance(v, (str, int, float, bool))
        }
        meta.setdefault("created_at", datetime.now(timezone.utc).isoformat())
        with self._lock:
            client = self._get_client()
            collection = client.get_or_create_collection(
                self._memory_collection_name(user_id),
                embedding_function=None,
            )
            collection.add(
                ids=[mid],
                documents=[content],
                embeddings=self._get_embedding_fn()([content]),
                metadatas=[meta],
            )
        return mid

    def search_memories(
        self,
        user_id: int,
        query: str,
        top_k: int = 5,
    ) -> list[dict]:
        """按语义检索长期记忆，返回 [{text, distance, metadata}]。"""
        q = (query or "").strip()
        if not q:
            return []
        with self._lock:
            client = self._get_client()
            try:
                collection = client.get_collection(self._memory_collection_name(user_id))
            except Exception:
                return []
            result = collection.query(
                query_embeddings=self._get_embedding_fn()([q]),
                n_results=max(1, int(top_k)),
            )
        docs = result.get("documents", [[]])[0] or []
        dists = result.get("distances", [[]])[0] or []
        metas = result.get("metadatas", [[]])[0] or []
        return [
            {"text": t, "distance": d, "metadata": m or {}}
            for t, d, m in zip(docs, dists, metas)
        ]

    # ---- 工具注册 ----

    def _register_tools(self) -> None:
        self.tools.register_tool(tool=self.search_documents)

    def get_tools(self) -> Tools:
        return self.tools


class FtsVectorStore:
    """SQLite FTS5 关键词检索——Android 上的 chroma 替代品。

    为什么要有它：ChromaStore 依赖 chromadb（Rust 扩展）和 fastembed（ONNX），
    这两个在 Chaquopy 里装不上，平板上 `search_knowledge_base` 只能报错。
    FTS5 是 SQLite 自带的扩展（无新依赖），Chaquopy 的 SQLite 直接可用。

    检索原理不同（BM25 关键词排序 vs 向量语义相似），但对外的接口、返回结构和
    tools 都跟 ChromaStore 保持一致，上层（chat_tools / kb / memory）不用改：
        index_document / search_documents / search_document /
        delete_document_index / add_memory / search_memories

    中文没有空格，FTS5 的 unicode61 分词器会把整句当成一个 token（等于搜不到），
    所以入库和检索前都先过 _bigrams()：`矩阵的秩` -> `矩阵 阵的 的秩`。
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        # 构造函数不碰 sqlite：模块导入时就建单例，不能因为文件系统/扩展问题炸掉
        self._ready = False
        # 工具包名字沿用 "chroma"：tina 会把包名拼进工具名
        # （chroma_search_documents），跨平台保持一致，提示词/日志里不会变名字
        self.tools = Tools(name="chroma")
        self._register_tools()

    # ---- 基础设施 ----

    @property
    def db_path(self) -> Path:
        """索引文件位置：<storage_dir>/fts.db。"""
        return config.storage_dir / "fts.db"

    def _connect(self) -> sqlite3.Connection:
        """每次操作单独开连接（FastAPI 在线程池里跑，连接不能跨线程复用）。"""
        path = self.db_path
        path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(path), timeout=15.0)
        # WAL：检索不会被正在进行的写入阻塞（导入大书时体验差别明显）
        conn.execute("PRAGMA journal_mode=WAL")
        if not self._ready:
            self._ensure_schema(conn)
            self._ready = True
        return conn

    @staticmethod
    def _ensure_schema(conn: sqlite3.Connection) -> None:
        """建表（幂等）。

        content 是喂给 FTS5 的 bigram 串（会被 unicode61 切成词），raw 存原文
        ——检索结果要回显给人看，不能把 `矩阵 阵的 的秩` 这种切好的串直接甩出去。
        """
        conn.execute(
            "CREATE VIRTUAL TABLE IF NOT EXISTS chunks USING fts5("
            "document_id UNINDEXED,"
            "chunk_index UNINDEXED,"
            "content,"
            "raw UNINDEXED,"
            "tokenize = 'unicode61'"
            ")"
        )
        conn.execute(
            "CREATE VIRTUAL TABLE IF NOT EXISTS memories USING fts5("
            "user_id UNINDEXED,"
            "memory_id UNINDEXED,"
            "content,"
            "raw UNINDEXED,"
            "metadata UNINDEXED,"
            "tokenize = 'unicode61'"
            ")"
        )
        conn.commit()

    # ---- 索引 ----

    def index_document(self, doc_id: str, text: str, *, batch_size: int = 256) -> int:
        """切块 + bigram 后写进 FTS5，返回 chunk 数。

        跟 ChromaStore 一样是「重建」语义：先删掉该文档的旧块再写，
        重复导入同一本书不会留下两份索引。batch_size 只为接口一致
        （SQLite 写入很快，分批主要是别让一次 executemany 的参数太多）。
        """
        doc = str(doc_id)
        chunks = _chunk_text(text or "", size=_FTS_CHUNK_SIZE, overlap=_FTS_CHUNK_OVERLAP)
        size = max(1, int(batch_size or 256))
        with self._lock:
            conn = self._connect()
            try:
                conn.execute("DELETE FROM chunks WHERE document_id = ?", (doc,))
                for start in range(0, len(chunks), size):
                    part = chunks[start : start + size]
                    conn.executemany(
                        "INSERT INTO chunks(document_id, chunk_index, content, raw) "
                        "VALUES (?, ?, ?, ?)",
                        [
                            (doc, start + i, _bigrams(c), c)
                            for i, c in enumerate(part)
                        ],
                    )
                conn.commit()
            finally:
                conn.close()
        if chunks:
            logger.info("FTS 索引完成 doc=%s chunks=%s", doc, len(chunks))
        return len(chunks)

    def delete_document_index(self, doc_id: str) -> None:
        with self._lock:
            conn = self._connect()
            try:
                conn.execute("DELETE FROM chunks WHERE document_id = ?", (str(doc_id),))
                conn.commit()
            finally:
                conn.close()

    # ---- 检索（供代码直接调用） ----

    def search_document(
        self,
        doc_id: str,
        query: str,
        top_k: int = 5,
        max_chars: int = 800,
    ) -> list[dict]:
        """检索单文档，返回 [{text, distance}]。"""
        hits = self.search_documents(query, top_k, [str(doc_id)], max_chars)
        return [{"text": h["text"], "distance": h["distance"]} for h in hits]

    def search_documents(
        self,
        query: str,
        top_k: int = 5,
        document_ids: list[str] | None = None,
        max_chars: int = 500,
    ) -> list[dict]:
        """
        跨指定文档检索，返回 [{document_id, text, distance}]。
        Args:
            query:检索的字符串
            top_k:返回最大结果数
            document_ids:文档id，为 None 时检索全部文档；否则只检索指定文档。
        """
        q = "" if query is None else str(query)
        if not q.strip():
            return []
        limit = max(1, int(top_k))
        with self._lock:
            try:
                rows = self._search_chunk_rows(q, limit, document_ids)
            except Exception as e:
                logger.warning("FTS 检索失败：%s", e)
                return []
        return [
            {
                "document_id": doc_id,
                "text": _truncate(raw, max_chars),
                "distance": distance,
            }
            for doc_id, raw, distance in rows
        ]

    def _search_chunk_rows(
        self,
        query: str,
        limit: int,
        document_ids: list[str] | None,
    ) -> list[tuple[str, str, float]]:
        """返回 [(document_id, 原文, distance)]，distance 越小越相似。"""
        ids = None if document_ids is None else [str(d) for d in document_ids]
        if ids is not None and not ids:
            return []
        # 文档多到塞不进一条 SQL 的 IN 子句时，先不筛、多捞一些再在 Python 里过滤
        clause = _in_clause("document_id", ids) if ids is not None else None
        where, where_params = ("", ()) if clause is None else (clause[0], tuple(clause[1]))
        py_filter = set(ids) if (ids is not None and clause is None) else None
        tokens = _tokens(query)
        # 要在 Python 里过滤文档时得多捞一些，否则过滤完可能不够 limit 条
        fetch = limit * 20 if py_filter is not None else limit

        conn = self._connect()
        try:
            rows = self._match(
                conn, "chunks", "document_id, raw, content", query, fetch, where, where_params
            )
            if not rows:
                rows = self._match_quorum(
                    conn, "chunks", "document_id, raw, content", query, fetch, where, where_params
                )
        finally:
            conn.close()
        if py_filter is not None:
            rows = [r for r in rows if r[0] in py_filter]
        return _rank(rows, tokens, limit)

    def _match(
        self,
        conn: sqlite3.Connection,
        table: str,
        columns: str,
        query: str,
        limit: int,
        where: str = "",
        where_params: tuple = (),
    ) -> list[tuple]:
        """整句 AND 检索 + bm25 排序（最严格、最准的一档）。

        bm25() 是「越负越相关」，所以 ORDER BY 升序。
        columns 里要带上 content，_rank() 靠它算命中覆盖率。
        """
        expr = _match_expr(query, "AND")
        if not expr:
            return []
        sql = f"SELECT {columns}, bm25({table}) AS score FROM {table} WHERE {table} MATCH ?"
        params: list = [expr]
        if where:
            sql += f" AND {where}"
            params.extend(where_params)
        sql += " ORDER BY score LIMIT ?"
        params.append(limit)
        return conn.execute(sql, params).fetchall()

    def _match_quorum(
        self,
        conn: sqlite3.Connection,
        table: str,
        columns: str,
        query: str,
        limit: int,
        where: str = "",
        where_params: tuple = (),
    ) -> list[tuple]:
        """AND 一条都没命中时的放宽档：OR 召回 + 覆盖率过滤。

        问句里多出来的字会让 AND 全落空（「矩阵的秩怎么求」里的「秩怎/怎么/么求」
        在原文中根本不存在），但也不能退成纯 OR —— 那样「完全不相关的词」也会
        因为碰巧含「相关」而命中。折中：query 的二字词至少命中一半（且不少于 2 个）。
        """
        tokens = _tokens(query)
        if len(tokens) < 3:
            # 1~2 个词时 AND 已经等于「全部命中」，放宽没有意义
            return []
        need = _quorum_need(len(tokens))
        expr = _match_expr(query, "OR")
        sql = f"SELECT {columns}, bm25({table}) AS score FROM {table} WHERE {table} MATCH ?"
        params: list = [expr]
        if where:
            sql += f" AND {where}"
            params.extend(where_params)
        sql += " ORDER BY score LIMIT ?"
        params.append(max(limit * 10, 50))
        out: list[tuple] = []
        for row in conn.execute(sql, params):
            if _covered(tokens, row[-2]) >= need:
                out.append(row)
        return out

    # ---- 长期记忆（接口与 ChromaStore 对齐，平板上 memory.py 也能用） ----

    def add_memory(
        self,
        user_id: int,
        text: str,
        *,
        metadata: Optional[dict] = None,
    ) -> str:
        """把一条记忆写进 FTS 索引，返回 memory_id（失败返回空串）。"""
        import uuid as _uuid

        content = (text or "").strip()
        if not content:
            return ""
        mid = _uuid.uuid4().hex
        meta = {
            k: v
            for k, v in (metadata or {}).items()
            if isinstance(v, (str, int, float, bool))
        }
        meta.setdefault("created_at", datetime.now(timezone.utc).isoformat())
        with self._lock:
            conn = self._connect()
            try:
                conn.execute(
                    "INSERT INTO memories(user_id, memory_id, content, raw, metadata) "
                    "VALUES (?, ?, ?, ?, ?)",
                    (
                        str(user_id),
                        mid,
                        _bigrams(content),
                        content,
                        json.dumps(meta, ensure_ascii=False),
                    ),
                )
                conn.commit()
            finally:
                conn.close()
        return mid

    def search_memories(
        self,
        user_id: int,
        query: str,
        top_k: int = 5,
    ) -> list[dict]:
        """按关键词检索长期记忆，返回 [{text, distance, metadata}]。"""
        q = (query or "").strip()
        if not q:
            return []
        limit = max(1, int(top_k))
        where, where_params = "user_id = ?", (str(user_id),)
        tokens = _tokens(q)
        with self._lock:
            conn = self._connect()
            try:
                rows = self._match(
                    conn, "memories", "raw, metadata, content", q, limit, where, where_params
                )
                if not rows:
                    rows = self._match_quorum(
                        conn, "memories", "raw, metadata, content", q, limit, where, where_params
                    )
            finally:
                conn.close()
        out = []
        for raw, meta_json, distance in _rank(rows, tokens, limit):
            try:
                meta = json.loads(meta_json) if meta_json else {}
            except ValueError:
                meta = {}
            out.append(
                {
                    "text": raw,
                    "distance": distance,
                    "metadata": meta if isinstance(meta, dict) else {},
                }
            )
        return out

    # ---- 工具注册 ----

    def _register_tools(self) -> None:
        self.tools.register_tool(tool=self.search_documents)

    def get_tools(self) -> Tools:
        return self.tools


def _is_cjk(ch: str) -> bool:
    code = ord(ch)
    return (
        0x3400 <= code <= 0x4DBF  # 扩展 A
        or 0x4E00 <= code <= 0x9FFF  # 基本区
        or 0xF900 <= code <= 0xFAFF  # 兼容汉字
        or 0x3040 <= code <= 0x30FF  # 日文假名（教材里偶尔混着）
        or 0xAC00 <= code <= 0xD7AF  # 韩文
    )


def _bigrams(text: str) -> str:
    """中文按二字切分（bigram），英文/数字按词切分，返回空格分隔的 token 串。

    FTS5 的 unicode61 只按词边界切，中文整句会变成一个 token（搜不到），
    所以入库和检索前都先过这里：
        "矩阵的秩"        -> "矩阵 阵的 的秩"
        "矩阵的秩 rank 2" -> "矩阵 阵的 的秩 rank 2"
    单字成段时保留原字（"秩" -> "秩"），标点/空白直接丢掉。
    """
    if not text:
        return ""
    tokens: list[str] = []
    run: list[str] = []  # 连续汉字的缓冲

    def _flush() -> None:
        if not run:
            return
        if len(run) == 1:
            tokens.append(run[0])
        else:
            tokens.extend(run[i] + run[i + 1] for i in range(len(run) - 1))
        run.clear()

    i, n = 0, len(text)
    while i < n:
        ch = text[i]
        if _is_cjk(ch):
            run.append(ch)
            i += 1
            continue
        _flush()
        m = _ASCII_WORD_RE.match(text, i)
        if m:
            tokens.append(m.group(0).lower())
            i = m.end()
        else:
            i += 1
    _flush()
    return " ".join(tokens)


def _match_expr(query: str, operator: str = "AND") -> str:
    """把 query 变成 FTS5 的 MATCH 表达式（token 加引号，去重后按 operator 连接）。"""
    tokens = _tokens(query)
    if not tokens:
        return ""
    return f" {operator} ".join(f'"{t}"' for t in tokens)


def _tokens(query: str) -> list[str]:
    """query 去重后的 token 列表（保持顺序，便于日志/调试）。"""
    return list(dict.fromkeys(_bigrams(query).split()))


def _distance(coverage: float, score: float) -> float:
    """bm25 分数 + 命中覆盖率 -> 「越小越相似」的正数距离。

    bm25() 越负越相关，取 -score 当相关度；小语料下（只有 1~2 条记忆时）bm25 的
    idf 会退化成 0，纯 bm25 会把「完全命中」算成距离 1.00，看着像没命中，所以再
    加上覆盖率兜底：全命中一定比命中一半近。
    """
    relevance = max(0.0, -float(score or 0.0))
    return 1.0 / (1.0 + max(0.0, float(coverage)) + relevance)


def _rank(rows: list[tuple], tokens: list[str], limit: int) -> list[tuple]:
    """把 (..., content, bm25) 行换成 (..., distance)，按 distance 升序取前 limit 条。"""
    scored = [
        (*row[:-2], _distance(_coverage(tokens, row[-2]), row[-1]))
        for row in rows
    ]
    scored.sort(key=lambda r: r[-1])
    return scored[:limit]


def _quorum_need(n_tokens: int) -> int:
    """放宽档的门槛：query 的二字词至少命中一半，且不少于 2 个。"""
    return max(2, (n_tokens + 1) // 2)


def _covered(tokens: list[str], content: str) -> int:
    """content（bigram 串）里命中了几个 query token。按空格整词比对，避免误判。"""
    padded = f" {content} "
    return sum(1 for t in tokens if f" {t} " in padded)


def _coverage(tokens: list[str], content: str) -> float:
    """命中覆盖率 0~1。"""
    if not tokens:
        return 0.0
    return _covered(tokens, content) / len(tokens)


def _in_clause(column: str, values: list[str]) -> tuple[str, list[str]] | None:
    """拼 IN 子句；值太多（超过 SQLite 参数上限）时返回 None，交给调用方在 Python 里过滤。"""
    if not values or len(values) > _MAX_IN_PARAMS:
        return None
    placeholders = ",".join("?" * len(values))
    return f"{column} IN ({placeholders})", list(values)


def _chunk_text(text: str, size: int = 800, overlap: int = 120) -> list[str]:
    """定长切块 + 重叠。"""
    if not text:
        return []
    chunks: list[str] = []
    start = 0
    n = len(text)
    while start < n:
        end = min(start + size, n)
        chunks.append(text[start:end])
        if end == n:
            break
        start = max(end - overlap, start + 1)
    return chunks


def _truncate(text: str, max_chars: int) -> str:
    if len(text) > max_chars:
        return text[:max_chars] + "…"
    return text


def _format_results(results: list[dict], label: str) -> str:
    if not results:
        return "未找到相关内容"
    lines = []
    for i, r in enumerate(results, 1):
        lines.append(f"[{i}] {label}片段（相关度 {r['distance']:.2f}）\n{r['text']}")
    return "\n\n".join(lines)


# 模块级单例：桌面端共用同一个 chroma client + 工具集；
# Android（Chaquopy）没有 chromadb/fastembed，换成 SQLite FTS5 实现。
# 名字必须保持 chroma_store——全项目都是 `from .rag import chroma_store`。
chroma_store: ChromaStore | FtsVectorStore = (
    FtsVectorStore() if is_android() else ChromaStore()
)
