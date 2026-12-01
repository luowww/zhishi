"""Chaquopy 探测脚本：把「能不能用」的结论直接返回给 Kotlin。

只做三件事：
1. 逐个 import 我们后端依赖的包，记录成功/失败
2. 试 SQLite FTS5（替代 chromadb 的关键）
3. 试 Python → Kotlin 桥（以后 ONNX 嵌入要走这条路）
"""

import importlib
import sqlite3
import traceback

# 我们后端真正要用的包（按重要性排序）
PACKAGES = [
    "fastapi",
    "uvicorn",
    "pydantic",
    "jinja2",
    "httpx",
    "multipart",
    "numpy",
    "PIL",
    "pypdf",
    "jieba",
    "pdfminer",
]


def check_imports() -> str:
    """逐个 import，返回「成功 / 失败 + 原因」。"""
    lines = []
    ok = 0
    for name in PACKAGES:
        try:
            mod = importlib.import_module(name)
            version = getattr(mod, "__version__", "")
            lines.append("  OK   %-12s %s" % (name, version))
            ok += 1
        except Exception as exc:  # noqa: BLE001 - 就是要看真实异常
            lines.append("  FAIL %-12s %s: %s" % (name, type(exc).__name__, exc))
    lines.append("  ---- %d/%d 成功 ----" % (ok, len(PACKAGES)))
    return "\n".join(lines)


def check_fts5() -> str:
    """SQLite 的 FTS5 能不能用（这是替代 chromadb 的方案）。

    中文分词不靠 SQLite 自带的（它对中文不友好），而是用 jieba 把词切好、
    空格连起来再灌进 FTS5 —— 所以还要验证 jieba 能不能跑。
    """
    lines = []
    try:
        conn = sqlite3.connect(":memory:")
        conn.execute("CREATE VIRTUAL TABLE t USING fts5(content)")
        lines.append("  OK   FTS5 可用")
    except Exception as exc:  # noqa: BLE001
        return "  FAIL FTS5 不可用: %s: %s" % (type(exc).__name__, exc)

    # 用 jieba 分词后再入索引，验证「中文检索」这条路
    try:
        import jieba

        docs = [
            "矩阵的秩等于行阶梯形矩阵中非零行的个数",
            "行列式为零说明向量组线性相关",
            "特征值与特征向量满足 Ax=λx",
        ]
        for i, text in enumerate(docs):
            tokens = " ".join(jieba.cut(text))
            conn.execute("INSERT INTO t(rowid, content) VALUES (?, ?)", (i, tokens))
        conn.commit()

        query = " ".join(jieba.cut("矩阵的秩"))
        rows = conn.execute(
            "SELECT rowid FROM t WHERE t MATCH ? ORDER BY rank", (query,)
        ).fetchall()
        lines.append("  OK   jieba 分词 + FTS5 检索：query=%r 命中 %d 条" % (query, len(rows)))
        if rows:
            hit = docs[rows[0][0]]
            lines.append("       首条命中：%s" % hit[:30])
    except Exception as exc:  # noqa: BLE001
        lines.append("  FAIL jieba/FTS5 检索: %s: %s" % (type(exc).__name__, exc))
        lines.append(traceback.format_exc()[-300:])
    finally:
        conn.close()
    return "\n".join(lines)


def check_kotlin_bridge() -> str:
    """Python 调 Kotlin：以后 ONNX 嵌入要从这里过（Python 传文本，Kotlin 算向量）。"""
    try:
        from java import jclass  # Chaquopy 提供

        activity = jclass("com.zhishi.probe.MainActivity")
        # 静态方法拿不到实例，这里用反射式调用验证「类能被解析到」
        lines = ["  OK   jclass 能加载 com.zhishi.probe.MainActivity"]
        try:
            # 直接调一个 Java 标准库的方法，确认 JNI 通道是通的
            System = jclass("java.lang.System")
            lines.append("  OK   JNI 调用：currentTimeMillis=%s" % System.currentTimeMillis())
        except Exception as exc:  # noqa: BLE001
            lines.append("  FAIL JNI 调用: %s: %s" % (type(exc).__name__, exc))
        return "\n".join(lines)
    except Exception as exc:  # noqa: BLE001
        return "  FAIL jclass: %s: %s" % (type(exc).__name__, exc)
