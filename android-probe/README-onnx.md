# Android 本地向量嵌入（ONNX Runtime + Kotlin）

知拾的语义检索原来靠 Python 的 `fastembed`，而 `fastembed` 依赖 `onnxruntime` 的
Python 轮子 —— Android 上没有可用的 wheel，Chaquopy 会尝试源码编译然后失败
（`build.gradle` 里那行 `// install "onnxruntime"  // 预期失败`）。

所以改成：**推理放 Kotlin，Python 通过 Chaquopy 调过去**。

```
backend/src/services/rag.py           ← _get_embedding_fn() 调 embedder.embed()
        ↓ (Python)
android-probe/.../python/embedder.py  ← KotlinEmbedder：jclass("com.zhishi.probe.OnnxEmbedder")
        ↓ (Chaquopy JNI，同进程)
android-probe/.../probe/OnnxEmbedder.kt  ← ai.onnxruntime（官方 Android AAR）
        ↓
assets/models/bge-small-zh/model_optimized.onnx   ← BAAI/bge-small-zh-v1.5，512 维
```

本文覆盖：模型怎么放进去、依赖版本、`MainActivity` / `server.py` / `rag.py` 怎么接线
（**只写文档，没改这些文件**）、怎么验证、出问题怎么查。

---

## 1. 文件清单

新增：

| 文件 | 作用 |
| --- | --- |
| `app/src/main/java/com/zhishi/probe/OnnxEmbedder.kt` | 单例。`init()` 加载模型、`embed()` 批量推理，取 `[CLS]` + L2 归一化 |
| `app/src/main/java/com/zhishi/probe/Tokenizer.kt` | `tokenizer.json` 的两套实现：DJL（首选）+ 内置 WordPiece（兜底） |
| `app/src/main/python/embedder.py` | Python 门面：`list[str] → Java String[] → float[][] → list[list[float]]` |

改动：

| 文件 | 改动 |
| --- | --- |
| `app/build.gradle` | 加 `onnxruntime-android` / `djl.huggingface:tokenizers` 依赖；`androidResources.noCompress += ["onnx"]` |
| `app/src/main/java/com/zhishi/probe/MainActivity.kt` | **只加了一段注释掉的 TODO**，现有逻辑一行没动 |
| `.gitignore` | 忽略 `android-probe/app/src/main/assets/models/`（90MB 模型不入库） |

## 2. 依赖版本

| 依赖 | 版本 | 说明 |
| --- | --- | --- |
| `com.microsoft.onnxruntime:onnxruntime-android` | `1.20.0` | 官方 Android AAR，自带 `arm64-v8a` 的 `libonnxruntime.so`。`abiFilters` 已限 arm64 |
| `ai.djl.huggingface:tokenizers` | `0.30.0` | 纯 Java 的 HuggingFace tokenizer 实现（无 JNI），直接吃 `tokenizer.json` |
| `org.json` | Android 平台自带 | 兜底 WordPiece 用它解析 `tokenizer.json` 的词表，不需要额外依赖 |

> `ai.djl.huggingface:tokenizers` 会传递引入 `ai.djl:api`（约 2MB）。如果哪天它和
> Android 打架（比如 `NoClassDefFoundError`），**功能不会挂**：`Tokenizer.kt` 会自动
> 退回内置 WordPiece 实现，logcat 里会有一条 `W OnnxTokenizer: DJL 分词器不可用…`。

## 3. 准备模型（一次性，构建前必做）

模型不在 git 里（90MB），每次 clone / CI 都要手动放一份：

```
android-probe/app/src/main/assets/models/bge-small-zh/
├── model_optimized.onnx   90.4 MB   ← 必须
└── tokenizer.json          0.4 MB   ← 必须
```

开发机上的源在 fastembed 缓存里，**注意是 HuggingFace 的 hub 布局**，不在根目录下：

```
C:\Users\qiqi\.cache\zhishi\fastembed\
└── models--Qdrant--bge-small-zh-v1.5\
    └── snapshots\<40 位 revision>\
        ├── model_optimized.onnx    94,781,076 B（≈90.4 MiB）
        ├── tokenizer.json          439,125 B
        ├── tokenizer_config.json
        ├── special_tokens_map.json
        └── config.json
```

PowerShell（自动找 snapshot 目录）：

```powershell
$snap = Get-ChildItem "$env:USERPROFILE\.cache\zhishi\fastembed\models--Qdrant--bge-small-zh-v1.5\snapshots" -Directory |
        Select-Object -First 1
$dst  = "android-probe\app\src\main\assets\models\bge-small-zh"
New-Item -ItemType Directory -Force -Path $dst | Out-Null
Copy-Item "$($snap.FullName)\model_optimized.onnx" $dst -Force
Copy-Item "$($snap.FullName)\tokenizer.json"       $dst -Force
# 下面三个运行时不读，留着方便排查（都很小）
Copy-Item "$($snap.FullName)\tokenizer_config.json" $dst -Force
Copy-Item "$($snap.FullName)\config.json"           $dst -Force
Copy-Item "$($snap.FullName)\special_tokens_map.json" $dst -Force
Get-ChildItem $dst -File | ForEach-Object { "{0,-32} {1,12:N0} B" -f $_.Name, $_.Length }
```

bash / macOS / Linux：

```bash
SNAP=$(ls -d ~/.cache/zhishi/fastembed/models--Qdrant--bge-small-zh-v1.5/snapshots/*/ | head -1)
DST=android-probe/app/src/main/assets/models/bge-small-zh
mkdir -p "$DST"
cp "$SNAP"model_optimized.onnx "$SNAP"tokenizer.json "$SNAP"tokenizer_config.json "$SNAP"config.json "$DST"/
ls -lh "$DST"
```

自检：

- `model_optimized.onnx` 约 **90.4 MB（94,781,076 B）**。如果是 24 MB 左右，那是 int8
  量化版，也能跑（输出仍是 float32），但精度略降。
- `tokenizer.json` 约 **429 KB**，里面应该是 `"model": {"type": "WordPiece", ...}`，
  词表 21128 条，`[PAD]=0 / [UNK]=100 / [CLS]=101 / [SEP]=102`。

> 这个模型已经确认过的关键属性（写代码时按它对齐的，换模型要重新确认）：
> - 输入 3 个：`input_ids` / `attention_mask` / `token_type_ids`（都是 int64）
> - 输出 1 个：`last_hidden_state`（`[batch, seq, 512]`，没有 `pooler_output`）
> - `config.json`：`hidden_size=512`、`max_position_embeddings=512`、4 层 8 头
> - `normalizer` 里 `lowercase=false`（bge-small-zh 区分大小写）

**CI 注意**：`.github/workflows/android-chaquopy-probe.yml` 目前不会把模型放进 assets。
也就是说 CI 产出的 APK 里没有模型，`OnnxEmbedder.init()` 会失败、语义检索降级成关键词检索
（不会崩）。要让 CI 也带上模型，需要额外加一步（例如从私有 Release / 对象存储下载后
`cp` 到 `android-probe/app/src/main/assets/models/bge-small-zh/`）。

## 4. 构建与安装

```bash
cd android-probe
./gradlew assembleDebug            # Windows: gradlew.bat assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

APK 体积会明显变大：模型 90MB + ORT 的 `.so`（arm64）约 15MB，
打出来的 debug APK 大致在 **150MB 上下**，这是预期内的。

## 5. 接线

### 5.1 `MainActivity`：初始化（TODO 已标出，未启用）

`MainActivity.kt` 的 `onCreate()` 里、后台线程 `Thread { ... }` 内，
`server.callAttr("start_in_thread")` 之后有一段注释掉的示例：

```kotlin
// ---- TODO(onnx): 本地向量嵌入初始化（示例，暂未启用）----
// runCatching {
//     OnnxEmbedder.init(applicationContext)
// }.onFailure { e ->
//     Log.w(TAG, "OnnxEmbedder 初始化失败，语义检索将降级", e)
// }
```

放这个位置的三个理由：

1. **不在主线程**：解压 90MB + 建 ONNX 会话要 1~3 秒，主线程做会 ANR。
2. **不拖慢 Python 启动**：uvicorn 已经在后台线程起着了，WebView 的 `/health`
   轮询照常进行，只是首屏会等 ONNX 就绪（最多 3 秒）。
3. **失败不影响启动**：`runCatching` 兜住，Python 侧的 `embedder.py` 发现
   `isReady() == false` 会抛 `EmbedderUnavailable`，`rag.py` 降级到关键词检索。

要去掉注释启用它，只取消那 4 行注释即可，其它一行不用改。

> 也可以完全不在 `MainActivity` 里初始化：`embedder.py` 的 `_ensure_ready()` 会
> 自己从 `Python.getPlatform().getApplication()` 拿 Context 再调一次 `init()`
> （幂等，重复调用直接返回）。区别只是「谁先触发这 1~3 秒」。

### 5.2 `server.py`：把 embedder 交给上层（文档，未改）

`server.py` 里不需要额外代码 —— `embedder.py` 和 `server.py` 同在
`app/src/main/python/` 这一层，`from embedder import get_embedder` 直接就能 import。

如果想让日志更早暴露问题，可以在 `_prepare_env()` 之后、`from src.main import app`
之前加一行「探针」（可选）：

```python
# server.py，放在 from src.main import app 之前
import logging
logger = logging.getLogger("zhishi.android")

def _warmup_embedder() -> None:
    """提前把 ONNX 会话建起来（1~3s），失败只记日志，不挡后端启动。"""
    try:
        from embedder import get_embedder

        emb = get_embedder()
        logger.info("本地嵌入可用：维度=%s", emb.dimension)
    except Exception as e:      # EmbedderUnavailable 或任何意外
        logger.warning("本地嵌入不可用，语义检索将降级为关键词检索：%s", e)
```

### 5.3 `rag.py`：`_get_embedding_fn()` 走 Android 分支（文档，未改）

`backend/src/services/rag.py` 现在的实现固定走 fastembed。Android 上要加一个分支：

```python
def _get_embedding_fn(self):
    if self._embedding_fn is not None:
        return self._embedding_fn

    # ---- Android：Kotlin 侧 onnxruntime 推理 ----
    if os.environ.get("ZHISHI_ANDROID"):
        from embedder import get_embedder          # 顶层 import 会污染桌面端，放函数里

        emb = get_embedder()
        emb.embed(["预热"])                        # 立刻暴露失败（解压 + 建会话，1~3s）

        def _embed(texts):
            items = [t if isinstance(t, str) else str(t) for t in texts]
            # 注意：Kotlin 内部按 8 条一批再切一次，这里的 16 不会把内存顶爆
            return emb.embed(items)

        self._embedding_fn = _embed
        return self._embedding_fn

    # ---- 桌面 / 服务器：保持原来的 fastembed 实现 ----
    from fastembed import TextEmbedding
    ...
```

调用方（`api/kb.py`、`agent_tools` 里的 `search_documents`）按现有逻辑 catch
异常后降级即可：

```python
try:
    hits = chroma_store.search_documents(query, top_k=5)
except Exception as e:            # 含 EmbedderUnavailable
    logger.warning("语义检索不可用，退回关键词检索：%s", e)
    hits = fts_search(query, top_k=5)     # 现有的 FTS5 + bigram 关键词检索
```

> 两个提醒：
> 1. `embed()` 返回的是 **已 L2 归一化**的向量，和 fastembed 的 `embed()` 行为一致
>    （bge 系默认归一化），所以 `chroma` 的 cosine 距离可以直接对比，不用改阈值。
> 2. Android 上 `chromadb` 也装不上（`build.gradle` 里注释掉了）。所以「语义检索」
>    真正落地还需要一个能跑的向量存储（sqlite + 手写 cosine，或换 `sqlite-vec`）。
>    本文只保证 `embed()` 这一层可用。

## 6. 验证

### 6.1 看 logcat（最主要的手段）

```bash
adb logcat -c
adb logcat -s OnnxEmbedder OnnxTokenizer zhishi-android
# 冷启动 App，预期看到（首次）：
```

```
I OnnxEmbedder: 从 assets 解压 models/bge-small-zh/model_optimized.onnx → /data/user/0/com.zhishi.probe/files/models/model_optimized.onnx
I OnnxEmbedder: 解压完成 model_optimized.onnx（90400 KB，1500ms）
I OnnxTokenizer: 分词器：djl-huggingface（tokenizer.json = tokenizer.json）
I OnnxEmbedder: 模型 /data/user/0/com.zhishi.probe/files/models/model_optimized.onnx (86 MB)
I OnnxEmbedder: 初始化完成：inputs=[input_ids, attention_mask, token_type_ids] outputs=[last_hidden_state] tokenizer=djl-huggingface 耗时=2100ms
I OnnxEmbedder: 嵌入维度 = 512
```

**第二次启动**（文件已解压）应该变成：

```
I OnnxEmbedder: 复用已解压的 model_optimized.onnx（90400 KB）
I OnnxEmbedder: 初始化完成：... 耗时=700ms
```

关注点：

- `耗时` 首次 **1~3 秒**是正常（解压 + 图优化）；超过 10 秒说明模型没走 `noCompress`，
  或者设备太老。
- `嵌入维度 = 512` —— 如果不是 512，说明 assets 里的模型不是 `bge-small-zh-v1.5`。
- `tokenizer=` 如果是 `builtin-wordpiece`，说明 DJL 没生效（功能仍然可用，
  但会丢一点 tokenizer.json 里的细节），往上翻应该有一条 `W OnnxTokenizer` 说明原因。

### 6.2 验证向量本身（可选）

`[CLS]` + L2 归一化之后，每个向量的模长应该 ≈ 1.0，且语义相近的句子 cosine 更高。
最省事的办法是临时在 `server.py` 加一个调试接口（验完删掉）：

```python
@app.get("/debug/embed")
def debug_embed(q: str = "第一章 绪论"):
    import math

    from embedder import get_embedder

    emb = get_embedder()
    a, b = emb.embed([q, q + "。"])
    return {
        "dim": len(a),
        "norm": round(math.sqrt(sum(v * v for v in a)), 6),          # 期望 ≈ 1.0
        "self_similarity": round(sum(x * y for x, y in zip(a, b)), 4),  # 期望 ≈ 1.0
        "head": [round(v, 4) for v in a[:4]],
    }
```

```bash
adb forward tcp:17777 tcp:17777
curl "http://127.0.0.1:17777/debug/embed?q=梯度下降"
# {"dim":512,"norm":1.0,"self_similarity":1.0,"head":[...]}
```

如果 `norm` 不是 1.0，或者任意两句话的向量几乎相同 —— 大概率是 `[CLS]` 位置取错、
`attention_mask` 全 0、或者模型输入名对不上（看 `初始化完成：inputs=[...]` 那行）。

### 6.3 验证降级路径（故意把模型删掉）

```bash
adb shell run-as com.zhishi.probe ls files/models        # 应该有 2 个文件 + 2 个 .stamp
adb shell run-as com.zhishi.probe rm files/models/model_optimized.onnx
adb shell am force-stop com.zhishi.probe
```
此时**不应该崩**：`OnnxEmbedder.init()` 抛异常被 `runCatching` 吃掉，
`embedder.py` 抛 `EmbedderUnavailable`，检索退回关键词。

## 7. 故障排查

| 现象（logcat / 异常） | 原因 | 处理 |
| --- | --- | --- |
| `FileNotFoundException: models/bge-small-zh/model_optimized.onnx` | 模型没复制进 assets | 见第 3 节；确认路径大小写完全一致 |
| `UnsatisfiedLinkError: dlopen failed: libonnxruntime.so` | ABI 不匹配 | `abiFilters` 只有 `arm64-v8a`；x86 模拟器装不上，用真机或临时加 `x86_64` |
| `W OnnxTokenizer: DJL 分词器不可用` | DJL 没进 APK / 被 R8 裁掉 / API < 26 | 功能可用（走内置 WordPiece）；要修就检查依赖或加 keep 规则 |
| `初始化失败：OrtException: ... invalid model` | 模型文件损坏（复制中断） | 删掉 `filesDir/models/*` 重新安装 APK |
| `IllegalStateException: OnnxEmbedder 未就绪` | 没 init 就 embed，或 init 失败 | 看 `OnnxEmbedder: 初始化失败` 那条 E 日志 |
| `维度不是预期的 512` | assets 里放错模型 | 换成 `bge-small-zh-v1.5` 的 `model_optimized.onnx` |
| 首次启动很卡、`耗时` > 10s | 设备老 / 模型被压缩过 | 确认 `androidResources { noCompress += ["onnx"] }` 生效 |
| `OutOfMemoryError` | batch 太大 | 调小 `OnnxEmbedder.BATCH_SIZE`（默认 8） |
| 16 KB page size 相关告警 | 老版本 ORT 的 .so 没按 16KB 对齐 | ORT ≥ 1.20；必要时升到 1.21+ |

## 8. 性能与内存（参考值）

- 模型常驻内存：fp32 权重 ~90MB，加上 ONNX 运行时与激活值，**稳定后约 150~200MB**。
- 单条 512 token 推理：中端平板（骁龙 7 系）约 **30~80ms**；短文本（<64 token）更快。
- 批处理：`embed()` 内部按 `BATCH_SIZE = 8` 切，并按 **batch 内最长序列** padding
  （不是死磕 512），所以短文本的算力和内存都省下来了。
- 注意力矩阵 ≈ `batch × heads × seq²`，想调大 batch 前先看这一项。

## 9. 已知限制 / 待真机确认

1. **DJL tokenizer 在 Android 上的实际表现**：纯 Java 实现，理论上没问题，
   但 `ai.djl:api` 会不会在 ART 上出幺蛾子，只能在真机上看日志确认。
   真不行就走内置 WordPiece（已验证逻辑，但没跑过真实语料）。
2. **minSdk 24 的兜底**：DJL 的入口只接受 `java.nio.file.Path`（API 26+）。
   `Tokenizer.kt` 里做了版本判断，API 24/25 会直接用内置 WordPiece。
   另外 DJL 若在低版本上碰 `java.time` 之类的 API，会在 logcat 里看到
   `NoClassDefFoundError: java.time.*` —— 那时在 `build.gradle` 打开
   `coreLibraryDesugaringEnabled true` + `desugar_jdk_libs` 即可，本项目
   目标设备（Android 15 平板）用不到这一步。
3. **模型输入/输出名**：已从 `model_optimized.onnx` 里确认是
   `input_ids` / `attention_mask` / `token_type_ids` → `last_hidden_state`。
   代码仍然按 `session.inputNames` 动态匹配（并支持 `:0` 后缀、`segment_ids` 等别名），
   换模型不用改代码；真机上瞄一眼日志里的 `inputs=[...]` 就能确认。
4. **CI 不构建带模型的 APK**：见第 3 节末尾。
5. **向量存储**：本文只做 embedding 这一层；Android 上 `chromadb` 装不了，
   「存 + 查」还需要单独的方案（sqlite-vec / 手写 cosine）。
6. **没跑过编译**：本机没有 JDK/SDK，Kotlin 代码是人工核对的（import、括号、API 签名），
   第一次 `./gradlew assembleDebug` 可能要修几个小问题（最可能是 DJL 的 API 名）。
