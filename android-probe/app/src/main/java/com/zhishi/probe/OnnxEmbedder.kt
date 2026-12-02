package com.zhishi.probe

import android.content.Context
import android.os.SystemClock
import android.util.Log
import ai.onnxruntime.OnnxTensor
import ai.onnxruntime.OrtEnvironment
import ai.onnxruntime.OrtSession
import ai.onnxruntime.TensorInfo
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.nio.LongBuffer
import kotlin.math.sqrt

/**
 * 本地向量嵌入：ONNX Runtime（官方 Android AAR）跑 BAAI/bge-small-zh-v1.5。
 *
 * 为什么不用 Python 的 fastembed：它要装 onnxruntime 的 Python 轮子，
 * Android 上没有可用的 wheel（Chaquopy 会尝试源码编译然后失败）。
 * 所以推理放在 Kotlin 侧，Python 通过 Chaquopy 的 `jclass()` 直接调这个单例
 * （见 python/embedder.py）。
 *
 * 用法（Kotlin）：
 * ```
 * OnnxEmbedder.init(applicationContext)          // 首次启动解压模型 + 建会话，1~3s
 * val vectors = OnnxEmbedder.embed(arrayOf("你好", "世界"))  // Array<FloatArray>，已 L2 归一化
 * OnnxEmbedder.release()                         // 可选：释放会话
 * ```
 *
 * 用法（Python / Chaquopy）：
 * ```python
 * OnnxEmbedder = jclass("com.zhishi.probe.OnnxEmbedder")
 * OnnxEmbedder.init(context, "models/bge-small-zh/model_optimized.onnx",
 *                   "models/bge-small-zh/tokenizer.json")
 * ```
 *
 * 所有对外方法都带 `@JvmStatic`，这样 Java / Chaquopy 能当静态方法调
 * （Kotlin 的 object 默认只有 INSTANCE 实例方法，`jclass().init()` 会找不到）。
 */
object OnnxEmbedder {

    private const val TAG = "OnnxEmbedder"

    /** assets 里的默认位置（README-onnx.md 有把模型复制进去的步骤） */
    const val DEFAULT_MODEL_ASSET = "models/bge-small-zh/model_optimized.onnx"
    const val DEFAULT_TOKENIZER_ASSET = "models/bge-small-zh/tokenizer.json"

    /**
     * 上下文长度上限。bge 系是 512；兜底分词器（Tokenizer.kt）也读这个值。
     */
    internal const val maxSeqLen = 512

    /**
     * 一次前向的文本条数。
     *
     * 注意力矩阵是 batch × heads × seq²，与 batch 成正比放大：
     * 8 × 8 × 512² × 4B ≈ 67MB/层峰值，足够安全。想更快可以调大（内存换时间）。
     */
    private const val BATCH_SIZE = 8

    private const val NORM_EPS = 1e-12
    private const val COPY_BUFFER = 65536

    private val initLock = Any()
    private val runLock = Any()

    @Volatile private var environment: OrtEnvironment? = null
    @Volatile private var session: OrtSession? = null
    @Volatile private var tokenizer: TokenizerBackend? = null
    @Volatile private var ready = false
    @Volatile private var embeddingDim = 0
    @Volatile private var lastError: String? = null

    // ---------------------------------------------------------------- 初始化

    /**
     * 加载模型。
     *
     * @param context 任何 Context（内部只用 applicationContext / filesDir / assets）
     * @param modelPath 绝对路径 = 直接读该文件；否则当作 **assets 里的相对路径**，
     *        首次启动解压到 `filesDir/models/`（ONNX Runtime 只接受真实文件路径）
     * @param tokenizerPath 同上
     * @throws IllegalStateException 初始化失败（模型缺失 / ORT 报错），失败后 [isReady] 仍为 false
     */
    @JvmStatic
    @JvmOverloads
    fun init(
        context: Context,
        modelPath: String = DEFAULT_MODEL_ASSET,
        tokenizerPath: String = DEFAULT_TOKENIZER_ASSET,
    ) {
        synchronized(initLock) {
            if (ready) {
                Log.i(TAG, "已经初始化过，跳过")
                return
            }
            val startedAt = SystemClock.elapsedRealtime()
            try {
                val appContext = context.applicationContext ?: context
                val modelFile = resolveFile(appContext, modelPath)
                val tokenizerFile = resolveFile(appContext, tokenizerPath)
                Log.i(TAG, "模型 ${modelFile.absolutePath} (${modelFile.length() / 1024 / 1024} MB)")

                val ortEnv = OrtEnvironment.getEnvironment()
                val options = OrtSession.SessionOptions().apply {
                    // 静态量化模型跑 ALL_OPT 收益很小，但也没有副作用
                    setOptimizationLevel(OrtSession.SessionOptions.OptLevel.ALL_OPT)
                    // 手机上开满线程反而更慢（大核就 2~3 个），限 4
                    setIntraOpNumThreads(
                        Runtime.getRuntime().availableProcessors().coerceIn(1, 4),
                    )
                }
                val ortSession = ortEnv.createSession(modelFile.absolutePath, options)
                val backend = createTokenizer(tokenizerFile)

                environment = ortEnv
                session = ortSession
                tokenizer = backend
                lastError = null
                ready = true

                Log.i(
                    TAG,
                    "初始化完成：inputs=${ortSession.inputNames} outputs=${ortSession.outputNames} " +
                        "tokenizer=${backend.name} 耗时=${SystemClock.elapsedRealtime() - startedAt}ms",
                )
            } catch (t: Throwable) {
                lastError = "${t.javaClass.simpleName}: ${t.message}"
                ready = false
                runCatching { session?.close() }
                runCatching { tokenizer?.close() }
                session = null
                tokenizer = null
                Log.e(TAG, "初始化失败：$lastError", t)
                throw IllegalStateException("OnnxEmbedder 初始化失败：$lastError", t)
            }
        }
    }

    // ------------------------------------------------------------------ 推理

    /**
     * 批量嵌入。
     *
     * @return 与 [texts] 等长的归一化向量数组（bge-small-zh-v1.5 = 512 维）
     * @throws IllegalStateException 未初始化 / 推理失败
     */
    @JvmStatic
    fun embed(texts: Array<String>): Array<FloatArray> {
        val ortSession = session
        val backend = tokenizer
        if (!ready || ortSession == null || backend == null) {
            val detail = lastError?.let { "（上次错误：$it）" } ?: ""
            throw IllegalStateException("OnnxEmbedder 未就绪，请先调用 init()$detail")
        }
        if (texts.isEmpty()) return emptyArray()

        // OrtSession.run 本身线程安全，但分词器不保证；FastAPI 那边是多线程调的，串行化更稳
        synchronized(runLock) {
            val out = arrayOfNulls<FloatArray>(texts.size)
            var start = 0
            while (start < texts.size) {
                val end = minOf(start + BATCH_SIZE, texts.size)
                runBatch(ortSession, backend, texts, start, end, out)
                start = end
            }
            return Array(texts.size) { i ->
                out[i] ?: throw IllegalStateException("第 $i 条文本没有拿到向量")
            }
        }
    }

    /** 单条便捷方法（查询串用） */
    @JvmStatic
    fun embedOne(text: String): FloatArray {
        val vectors = embed(arrayOf(text))
        return vectors[0]
    }

    private fun runBatch(
        ortSession: OrtSession,
        backend: TokenizerBackend,
        texts: Array<String>,
        start: Int,
        end: Int,
        out: Array<FloatArray?>,
    ) {
        val batch = end - start
        val encoded = Array(batch) { i -> backend.encode(texts[start + i] ?: "") }

        // 按 batch 内最长的一条 padding（而不是死磕 512），短文本能省一大截算力
        var seqLen = 2
        for (item in encoded) seqLen = maxOf(seqLen, minOf(item.ids.size, maxSeqLen))
        seqLen = ((seqLen + 7) / 8) * 8
        if (seqLen > maxSeqLen) seqLen = maxSeqLen

        val ids = LongArray(batch * seqLen)
        val mask = LongArray(batch * seqLen)
        val types = LongArray(batch * seqLen)
        for (b in 0 until batch) {
            val item = encoded[b]
            val offset = b * seqLen
            writeIds(item.ids, ids, offset, seqLen, backend.padId)
            writeMask(item.attentionMask, mask, offset, seqLen)
            writeMask(item.typeIds, types, offset, seqLen)
        }

        val ortEnv = environment
            ?: throw IllegalStateException("OrtEnvironment 已被释放，请重新 init()")
        val shape = longArrayOf(batch.toLong(), seqLen.toLong())
        val inputs = HashMap<String, OnnxTensor>(4)
        var result: OrtSession.Result? = null
        try {
            // 输入名不写死：不同导出版本可能是 input_ids / token_type_ids / attention_mask
            for (rawName in ortSession.inputNames) {
                val name = rawName.substringBefore(':')
                val data = when (name) {
                    "input_ids", "ids" -> ids
                    "attention_mask", "mask" -> mask
                    "token_type_ids", "segment_ids", "type_ids" -> types
                    else -> null
                }
                if (data == null) {
                    Log.w(TAG, "未知的模型输入「$rawName」，已跳过")
                    continue
                }
                inputs[rawName] = OnnxTensor.createTensor(ortEnv, LongBuffer.wrap(data), shape)
            }
            if (inputs.isEmpty()) {
                throw IllegalStateException("模型没有可识别的输入：${ortSession.inputNames}")
            }

            val runResult = ortSession.run(inputs)
            result = runResult
            val tensor = pickOutput(runResult, ortSession) as? OnnxTensor
                ?: throw IllegalStateException("模型输出不是张量")
            fillVectors(tensor, batch, start, out)
        } finally {
            runCatching { result?.close() }
            for (tensor in inputs.values) {
                runCatching { tensor.close() }
            }
        }
    }

    private fun pickOutput(result: OrtSession.Result, ortSession: OrtSession): Any {
        // 优先 last_hidden_state；拿不到就退到第一个输出
        for (name in ortSession.outputNames) {
            if (name.substringBefore(':') == "last_hidden_state") {
                val value = result.get(name)
                if (value.isPresent) return value.get()
            }
        }
        return result.get(0)
    }

    /** 从 [batch, seq, dim]（或已池化的 [batch, dim]）里取 [CLS] 位置并 L2 归一化。 */
    private fun fillVectors(
        tensor: OnnxTensor,
        batch: Int,
        start: Int,
        out: Array<FloatArray?>,
    ) {
        val info = tensor.info as? TensorInfo
            ?: throw IllegalStateException("输出张量没有 TensorInfo")
        val outputShape = info.shape
        val values = tensor.value ?: throw IllegalStateException("输出张量为空")

        when (outputShape.size) {
            3 -> {
                @Suppress("UNCHECKED_CAST")
                val cube = values as Array<Array<FloatArray>>
                val dim = outputShape[2].toInt()
                rememberDim(dim)
                for (b in 0 until batch) {
                    // 位置 0 恒为 [CLS]（padding 都在尾部），bge 的句向量就是它
                    out[start + b] = l2Normalize(cube[b][0])
                }
            }

            2 -> {
                // 少数导出版本自带池化，直接就是 [batch, dim]
                @Suppress("UNCHECKED_CAST")
                val matrix = values as Array<FloatArray>
                rememberDim(outputShape[1].toInt())
                for (b in 0 until batch) {
                    out[start + b] = l2Normalize(matrix[b])
                }
            }

            else -> throw IllegalStateException("不支持的输出维度：${outputShape.toList()}")
        }
    }

    private fun rememberDim(dim: Int) {
        if (embeddingDim == dim) return
        embeddingDim = dim
        Log.i(TAG, "嵌入维度 = $dim")
        if (dim != 512) {
            Log.w(TAG, "维度不是预期的 512，确认 assets 里的模型是不是 bge-small-zh-v1.5")
        }
    }

    /** ids 写入：超长时保留 [CLS] + 前 seqLen-1 个，末尾换成原序列最后一个（[SEP]）。 */
    private fun writeIds(src: LongArray, dst: LongArray, offset: Int, seqLen: Int, padId: Long) {
        if (src.size <= seqLen) {
            System.arraycopy(src, 0, dst, offset, src.size)
            for (i in src.size until seqLen) dst[offset + i] = padId
        } else {
            System.arraycopy(src, 0, dst, offset, seqLen - 1)
            dst[offset + seqLen - 1] = src[src.size - 1]
        }
    }

    private fun writeMask(src: LongArray, dst: LongArray, offset: Int, seqLen: Int) {
        val n = minOf(src.size, seqLen)
        System.arraycopy(src, 0, dst, offset, n)
        for (i in n until seqLen) dst[offset + i] = 0L
    }

    private fun l2Normalize(vec: FloatArray): FloatArray {
        var sum = 0.0
        for (v in vec) sum += v.toDouble() * v.toDouble()
        val norm = sqrt(sum)
        val scale = if (norm > NORM_EPS) 1.0 / norm else 0.0
        val out = FloatArray(vec.size)
        for (i in vec.indices) out[i] = (vec[i] * scale).toFloat()
        return out
    }

    // -------------------------------------------------------------- 状态/资源

    @JvmStatic
    fun isReady(): Boolean = ready

    /** 首次推理后才有值（bge-small-zh-v1.5 = 512），之前返回 0 */
    @JvmStatic
    fun dimension(): Int = embeddingDim

    /** 上次初始化失败的原因，没失败过返回空串 */
    @JvmStatic
    fun lastError(): String = lastError ?: ""

    /** 释放会话与分词器（OrtEnvironment 是进程级单例，不关） */
    @JvmStatic
    fun release() {
        synchronized(initLock) {
            ready = false
            runCatching { session?.close() }
            runCatching { tokenizer?.close() }
            session = null
            tokenizer = null
            Log.i(TAG, "已释放 ONNX 会话")
        }
    }

    // ---------------------------------------------------------------- assets

    /**
     * 绝对路径直接用；assets 相对路径则解压到 `filesDir/models/<文件名>`。
     * 解压过一次就复用（用 .stamp 记录 APK 更新时间，升级 APK 会自动重解压）。
     */
    private fun resolveFile(context: Context, path: String): File {
        val direct = File(path)
        if (direct.isAbsolute) {
            if (!direct.isFile) throw IllegalStateException("文件不存在：$path")
            return direct
        }
        val target = File(File(context.filesDir, "models"), path.substringAfterLast('/'))
        extractIfNeeded(context, path, target)
        return target
    }

    private fun extractIfNeeded(context: Context, assetPath: String, target: File) {
        val stampFile = File(target.parentFile, target.name + ".stamp")
        val signature = "$assetPath@${apkUpdateTime(context)}"
        val stamped = runCatching { stampFile.readText().trim() }.getOrDefault("")
        if (target.isFile && target.length() > 0L && stamped == signature) {
            Log.i(TAG, "复用已解压的 ${target.name}（${target.length() / 1024} KB）")
            return
        }

        target.parentFile?.mkdirs()
        val tmp = File(target.parentFile, target.name + ".part")
        val startedAt = SystemClock.elapsedRealtime()
        Log.i(TAG, "从 assets 解压 $assetPath → ${target.absolutePath}")
        context.assets.open(assetPath).use { input ->
            FileOutputStream(tmp).use { output -> input.copyTo(output, COPY_BUFFER) }
        }
        if (target.exists() && !target.delete()) {
            throw IOException("无法删除旧文件：${target.absolutePath}")
        }
        if (!tmp.renameTo(target)) {
            tmp.copyTo(target, overwrite = true)
            tmp.delete()
        }
        runCatching { stampFile.writeText(signature) }
        Log.i(
            TAG,
            "解压完成 ${target.name}（${target.length() / 1024} KB，${SystemClock.elapsedRealtime() - startedAt}ms）",
        )
    }

    @Suppress("DEPRECATION")
    private fun apkUpdateTime(context: Context): Long = try {
        context.packageManager.getPackageInfo(context.packageName, 0).lastUpdateTime
    } catch (e: Exception) {
        0L
    }
}
