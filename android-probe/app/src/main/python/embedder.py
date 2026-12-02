"""Kotlin 侧 ONNX 嵌入的 Python 门面（只在 Android / Chaquopy 下可用）。

为什么这么绕：`fastembed`（Python 的 ONNX 封装）在 Android 上装不了
（Chaquopy 没有 onnxruntime 的 wheel，源码编译必失败）。所以推理放在 Kotlin，
用官方 `com.microsoft.onnxruntime:onnxruntime-android`，这里通过 Chaquopy 的
`jclass()` 直接调 `com.zhishi.probe.OnnxEmbedder`，只做
「Python list ↔ Java String[] / float[][]」的搬运。

用法：
    from embedder import get_embedder, EmbedderUnavailable

    emb = get_embedder()
    vectors = emb.embed(["第一章 绪论", "第二章 方法"])   # list[list[float]]，512 维，已归一化

Kotlin 侧不可用时（模型没打进 assets / ORT 初始化失败 / 压根不是 Android 环境）
统一抛 [EmbedderUnavailable]，上层（rag.py 的 _get_embedding_fn）catch 之后
退回关键词检索即可 —— 语义检索是增强，不是必需。
"""

from __future__ import annotations

import logging
import threading
from typing import Iterable, Sequence

logger = logging.getLogger(__name__)

#: bge-small-zh-v1.5 的输出维度
EMBED_DIM = 512

#: 和 Kotlin 侧 OnnxEmbedder.DEFAULT_MODEL_ASSET / DEFAULT_TOKENIZER_ASSET 保持一致
DEFAULT_MODEL_ASSET = "models/bge-small-zh/model_optimized.onnx"
DEFAULT_TOKENIZER_ASSET = "models/bge-small-zh/tokenizer.json"

_KOTLIN_CLASS = "com.zhishi.probe.OnnxEmbedder"


class EmbedderUnavailable(RuntimeError):
    """Kotlin 侧 ONNX 嵌入不可用。

    上层应该 catch 它，然后降级到关键词（FTS5 / bigram）检索。
    """


class KotlinEmbedder:
    """把 Kotlin 的 `OnnxEmbedder` 包成 Python 对象。

    惰性初始化：第一次 embed() 才去 load 模型（解压 90MB + 建 ONNX 会话，1~3s），
    失败的原因会被记住，之后每次调用直接抛同一个 [EmbedderUnavailable]，
    不会反复重试把 logcat 刷满。
    """

    def __init__(
        self,
        model_asset: str = DEFAULT_MODEL_ASSET,
        tokenizer_asset: str = DEFAULT_TOKENIZER_ASSET,
    ) -> None:
        self._model_asset = model_asset
        self._tokenizer_asset = tokenizer_asset
        self._cls = None
        self._error: str | None = None
        self._lock = threading.Lock()
        self._string_array_factory = None

    # ------------------------------------------------------------ 对外 API

    @property
    def dimension(self) -> int:
        """向量维度（bge-small-zh-v1.5 固定 512）。"""
        return EMBED_DIM

    def is_available(self) -> bool:
        """探针：能初始化就 True，不抛异常。"""
        try:
            self._ensure_ready()
            return True
        except EmbedderUnavailable:
            return False

    def embed(self, texts: Sequence[str] | Iterable[str]) -> list[list[float]]:
        """把文本批量转成归一化向量。

        Args:
            texts: 任意可迭代的字符串（None / 非字符串会被转成字符串）

        Returns:
            与输入等长的 list[list[float]]，每条 [EMBED_DIM] 维，已 L2 归一化。

        Raises:
            EmbedderUnavailable: Kotlin 侧不可用或推理失败。
        """
        items = _normalize_texts(texts)
        if not items:
            return []

        cls = self._ensure_ready()
        try:
            java_texts = self._to_java_strings(items)
            matrix = cls.embed(java_texts)
        except Exception as e:  # Java 侧抛什么都是 Python 异常，统一降级
            raise EmbedderUnavailable(
                f"Kotlin OnnxEmbedder.embed() 调用失败: {type(e).__name__}: {e}"
            ) from e
        return _from_java_matrix(matrix, expected=len(items))

    def embed_one(self, text: str) -> list[float]:
        """单条便捷方法（查询串用）。"""
        vectors = self.embed([text])
        return vectors[0] if vectors else []

    # -------------------------------------------------------------- 初始化

    def _ensure_ready(self):
        if self._cls is not None:
            return self._cls
        with self._lock:
            if self._cls is not None:
                return self._cls
            if self._error is not None:
                raise EmbedderUnavailable(self._error)
            try:
                self._cls = self._load()
            except EmbedderUnavailable as e:
                # 记住失败原因：之后直接抛同一个异常，不反复触发解压 / 加载
                self._error = str(e)
                raise
            except Exception as e:
                self._error = f"Kotlin 嵌入初始化失败: {type(e).__name__}: {e}"
                logger.warning("%s", self._error)
                raise EmbedderUnavailable(self._error) from e
            return self._cls

    def _load(self):
        try:
            from java import jclass
        except ImportError as e:  # 桌面 / 普通 CPython
            raise EmbedderUnavailable(
                "当前不是 Chaquopy 环境（`from java import jclass` 失败），"
                "本地向量嵌入只在 Android APK 里可用"
            ) from e

        try:
            cls = jclass(_KOTLIN_CLASS)
        except Exception as e:
            raise EmbedderUnavailable(f"找不到 Kotlin 类 {_KOTLIN_CLASS}: {e}") from e

        # MainActivity 可能已经初始化过；没有的话这里补一次（幂等）
        if not cls.isReady():
            context = self._android_context()
            cls.init(context, self._model_asset, self._tokenizer_asset)

        if not cls.isReady():
            detail = ""
            try:
                detail = cls.lastError()
            except Exception:
                pass
            raise EmbedderUnavailable(
                "OnnxEmbedder.init() 没有把模型加载起来"
                + (f"（{detail}）" if detail else "")
                + "；检查 assets/models/bge-small-zh/ 是否打进了 APK，见 README-onnx.md"
            )

        logger.info("Kotlin ONNX 嵌入就绪（%s），维度=%s", cls.dimension(), EMBED_DIM)
        return cls

    @staticmethod
    def _android_context():
        """从 Chaquopy 的 AndroidPlatform 拿到 Application（一个 Context）。"""
        try:
            from com.chaquo.python import Python

            platform = Python.getPlatform()
            context = platform.getApplication()
        except Exception as e:
            raise EmbedderUnavailable(
                f"拿不到 Android Context（{type(e).__name__}: {e}）；"
                "可以在 MainActivity 里先调 OnnxEmbedder.init(applicationContext)"
            ) from e
        if context is None:
            raise EmbedderUnavailable("Android Context 为 null")
        return context

    # ------------------------------------------------------- 类型转换细节

    def _to_java_strings(self, items: list[str]):
        """Python list[str] → Java String[]（Chaquopy 的 jarray）。"""
        if self._string_array_factory is None:
            from java import jarray, jclass

            self._string_array_factory = jarray(jclass("java.lang.String"))
        array = self._string_array_factory(len(items))
        for i, text in enumerate(items):
            array[i] = text
        return array


# ---------------------------------------------------------------------------
# 类型转换
# ---------------------------------------------------------------------------


def _normalize_texts(texts: Sequence[str] | Iterable[str] | str | None) -> list[str]:
    if texts is None:
        return []
    if isinstance(texts, str):
        texts = [texts]
    out: list[str] = []
    for item in texts:
        if item is None:
            out.append("")
        elif isinstance(item, str):
            out.append(item)
        else:
            out.append(str(item))
    return out


def _as_list(value) -> list:
    """Java 数组 / numpy 数组 / Python list 统一成 Python list。"""
    if value is None:
        return []
    if hasattr(value, "tolist"):  # numpy.ndarray
        return list(value.tolist())
    try:
        return list(value)  # Chaquopy 的 Java 数组支持 len() / 迭代
    except TypeError:
        return [value]


def _from_java_matrix(matrix, expected: int) -> list[list[float]]:
    """Java float[][] → list[list[float]]。"""
    if matrix is None:
        raise EmbedderUnavailable("Kotlin OnnxEmbedder.embed() 返回了 null")
    rows = _as_list(matrix)
    if len(rows) != expected:
        raise EmbedderUnavailable(
            f"向量条数不匹配：期望 {expected}，实际 {len(rows)}"
        )
    return [[float(x) for x in _as_list(row)] for row in rows]


# ---------------------------------------------------------------------------
# 模块级单例
# ---------------------------------------------------------------------------

_embedder: KotlinEmbedder | None = None
_embedder_lock = threading.Lock()


def get_embedder() -> KotlinEmbedder:
    """全局单例（模型只加载一次，约 90MB 常驻）。"""
    global _embedder
    if _embedder is None:
        with _embedder_lock:
            if _embedder is None:
                _embedder = KotlinEmbedder()
    return _embedder


def embed(texts: Sequence[str]) -> list[list[float]]:
    """便捷入口：等价于 get_embedder().embed(texts)。"""
    return get_embedder().embed(texts)
