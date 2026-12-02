package com.zhishi.probe

import android.os.Build
import android.util.Log
import ai.djl.huggingface.tokenizers.HuggingFaceTokenizer
import androidx.annotation.RequiresApi
import org.json.JSONObject
import java.io.File
import java.util.Locale

/**
 * tokenizer.json（HuggingFace 格式）的两套实现。
 *
 * 1. [DjlTokenizer]：用 `ai.djl.huggingface:tokenizers`（纯 Java，无 JNI），
 *    完整支持 tokenizer.json 里的 normalizer / pre_tokenizer / post_processor，
 *    是首选。
 * 2. [WordPieceTokenizer]：DJL 依赖没打进 APK、或 DJL 加载失败时的兜底。
 *    只实现 BERT 那条链路（clean → CJK 切分 → 标点切分 → lowercase →
 *    WordPiece 贪心最长匹配），对本项目用的 bge-small-zh 完全够用。
 *
 * 两者都只负责「一条文本 → ids / attention_mask / token_type_ids」，
 * padding / 截断 / 组 batch 由 [OnnxEmbedder] 统一处理。
 */
internal class EncodedText(
    val ids: LongArray,
    val attentionMask: LongArray,
    val typeIds: LongArray,
)

internal interface TokenizerBackend : AutoCloseable {
    /** 日志里用，方便判断走的是哪条实现 */
    val name: String

    /** padding 用的 id。padding 位置会被 attention_mask 屏蔽，不影响 [CLS] 输出 */
    val padId: Long

    fun encode(text: String): EncodedText
}

private const val TAG = "OnnxTokenizer"

/**
 * 建分词器：优先 DJL，失败（类缺失 / tokenizer.json 不兼容）退回内置 WordPiece。
 *
 * 注意：DJL 的类只在 [DjlTokenizer] 里出现，这里 catch 的是 Throwable，
 * 所以即使 APK 里根本没有 djl 的 jar（NoClassDefFoundError），也能兜住。
 */
internal fun createTokenizer(file: File): TokenizerBackend {
    return try {
        val backend = DjlTokenizer(file)
        Log.i(TAG, "分词器：${backend.name}（tokenizer.json = ${file.name}）")
        backend
    } catch (t: Throwable) {
        Log.w(
            TAG,
            "DJL 分词器不可用（${t.javaClass.simpleName}: ${t.message}），退回内置 WordPiece",
            t,
        )
        val backend = WordPieceTokenizer(file)
        Log.i(TAG, "分词器：${backend.name}（词表 ${backend.vocabSize} 条）")
        backend
    }
}

// ---------------------------------------------------------------------------
// 首选：DJL HuggingFace tokenizers
// ---------------------------------------------------------------------------

internal class DjlTokenizer(file: File) : TokenizerBackend {

    // DJL 只接受 java.nio.file.Path（API 26+），而 minSdk 是 24。
    // 低版本在这里直接抛，createTokenizer() 会 catch 住并退回内置 WordPiece。
    private val tokenizer: HuggingFaceTokenizer =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            create(file)
        } else {
            throw UnsupportedOperationException(
                "DJL 分词器需要 java.nio.file.Path（API 26+），当前 API ${Build.VERSION.SDK_INT}",
            )
        }

    override val name: String = "djl-huggingface"

    // bge 系（BERT 词表）的 [PAD] 就是 0；padding 位被 attention_mask 屏蔽，取值不影响结果
    override val padId: Long = 0L

    override fun encode(text: String): EncodedText {
        // 只依赖 getIds()：单句、无 padding 时 attention_mask 恒为 1、
        // token_type_ids 恒为 0，自己造比多调两个 getter 更稳（DJL 各版本 API 略有差异）。
        val ids = tokenizer.encode(text).getIds()
        return EncodedText(
            ids = ids,
            attentionMask = LongArray(ids.size) { 1L },
            typeIds = LongArray(ids.size),
        )
    }

    override fun close() {
        tokenizer.close()
    }

    private companion object {
        @RequiresApi(Build.VERSION_CODES.O)
        fun create(file: File): HuggingFaceTokenizer =
            HuggingFaceTokenizer.newInstance(file.toPath())
    }
}

// ---------------------------------------------------------------------------
// 兜底：自己实现的 BERT WordPiece
// ---------------------------------------------------------------------------

internal class WordPieceTokenizer(file: File) : TokenizerBackend {

    override val name: String = "builtin-wordpiece"

    private val vocab: HashMap<String, Int>
    private val clsId: Long
    private val sepId: Long
    private val unkId: Long
    override val padId: Long

    private val prefix: String
    private val maxCharsPerWord: Int
    private val doLowerCase: Boolean

    val vocabSize: Int get() = vocab.size

    init {
        // tokenizer.json 约 400KB（bge-small-zh 词表 21128 条），org.json 解析几十毫秒
        val root = JSONObject(file.readText(Charsets.UTF_8))
        val model = root.getJSONObject("model")
        val vocabJson = model.getJSONObject("vocab")
        vocab = HashMap(vocabJson.length() * 2)
        val keys = vocabJson.keys()
        while (keys.hasNext()) {
            val token = keys.next()
            vocab[token] = vocabJson.getInt(token)
        }

        val rawPrefix = model.optString("continuing_subword_prefix", "##")
        // JSON 里可能是 null（org.json 会给出 "null" 字符串），兜一下
        prefix = if (rawPrefix.isEmpty() || rawPrefix == "null") "##" else rawPrefix
        maxCharsPerWord = model.optInt("max_input_chars_per_word", 100)

        clsId = (vocab["[CLS]"] ?: 101).toLong()
        sepId = (vocab["[SEP]"] ?: 102).toLong()
        unkId = (vocab["[UNK]"] ?: 100).toLong()
        padId = (vocab["[PAD]"] ?: 0).toLong()

        // BertNormalizer: {"type":"BertNormalizer","clean_text":true,
        //                  "handle_chinese_chars":true,"lowercase":true,...}
        val normalizer = root.optJSONObject("normalizer")
        doLowerCase = normalizer?.optBoolean("lowercase", true) ?: true
    }

    override fun encode(text: String): EncodedText {
        // 预留 2 个位置给 [CLS] / [SEP]，超长文本提前收手（后面 OnnxEmbedder 还会再截断一次）
        val limit = OnnxEmbedder.maxSeqLen - 2
        val ids = ArrayList<Long>(minOf(text.length / 2 + 2, limit + 2))
        ids.add(clsId)
        for (word in basicTokenize(text)) {
            ids.addAll(tokenizeWord(word))
            if (ids.size >= limit) break
        }
        ids.add(sepId)

        val n = ids.size
        val idArray = LongArray(n)
        for (i in 0 until n) idArray[i] = ids[i]
        return EncodedText(
            ids = idArray,
            attentionMask = LongArray(n) { 1L },
            typeIds = LongArray(n),
        )
    }

    override fun close() {
        // 没有需要释放的资源
    }

    // ---- BERT basic tokenizer ----

    private fun basicTokenize(text: String): List<String> {
        val cleaned = cleanText(text)
        val words = ArrayList<String>(cleaned.length / 2 + 4)
        val current = StringBuilder()
        fun flush() {
            if (current.isNotEmpty()) {
                words.add(current.toString())
                current.setLength(0)
            }
        }

        var i = 0
        while (i < cleaned.length) {
            val cp = cleaned.codePointAt(i)
            when {
                Character.isWhitespace(cp) -> flush()
                isChineseChar(cp) -> {
                    flush()
                    words.add(String(Character.toChars(cp)))
                }
                isPunctuation(cp) -> {
                    flush()
                    words.add(String(Character.toChars(cp)))
                }
                else -> current.append(Character.toChars(cp))
            }
            i += Character.charCount(cp)
        }
        flush()
        return words
    }

    /** BERT 的 _clean_text：丢掉 NUL / U+FFFD，控制字符与空白统一成单个空格。 */
    private fun cleanText(text: String): String {
        val sb = StringBuilder(text.length)
        var i = 0
        while (i < text.length) {
            val cp = text.codePointAt(i)
            when {
                cp == 0 || cp == 0xFFFD -> Unit
                Character.isWhitespace(cp) -> sb.append(' ')
                Character.getType(cp) == Character.CONTROL.toInt() -> sb.append(' ')
                else -> sb.appendCodePoint(cp)
            }
            i += Character.charCount(cp)
        }
        return if (doLowerCase) sb.toString().lowercase(Locale.ROOT) else sb.toString()
    }

    /** WordPiece 贪心最长匹配；任一段匹配不上，整词退化成 [UNK]（与 HF 行为一致）。 */
    private fun tokenizeWord(word: String): List<Long> {
        if (word.length > maxCharsPerWord) return listOf(unkId)
        val out = ArrayList<Long>(4)
        var start = 0
        while (start < word.length) {
            var end = word.length
            var id = -1
            while (start < end) {
                val piece = if (start > 0) {
                    prefix + word.substring(start, end)
                } else {
                    word.substring(start, end)
                }
                val found = vocab[piece]
                if (found != null) {
                    id = found
                    break
                }
                end--
            }
            if (id < 0) return listOf(unkId)
            out.add(id.toLong())
            start = end
        }
        return out
    }

    private fun isPunctuation(cp: Int): Boolean {
        // BERT 的 _is_punctuation：ASCII 标点 + Unicode P* 类别
        if ((cp in 33..47) || (cp in 58..64) || (cp in 91..96) || (cp in 123..126)) return true
        return when (Character.getType(cp)) {
            Character.CONNECTOR_PUNCTUATION.toInt(),
            Character.DASH_PUNCTUATION.toInt(),
            Character.START_PUNCTUATION.toInt(),
            Character.END_PUNCTUATION.toInt(),
            Character.INITIAL_QUOTE_PUNCTUATION.toInt(),
            Character.FINAL_QUOTE_PUNCTUATION.toInt(),
            Character.OTHER_PUNCTUATION.toInt(),
            -> true

            else -> false
        }
    }

    private fun isChineseChar(cp: Int): Boolean =
        (cp in 0x4E00..0x9FFF) || (cp in 0x3400..0x4DBF) || (cp in 0x20000..0x2A6DF) ||
            (cp in 0x2A700..0x2B73F) || (cp in 0x2B740..0x2B81F) || (cp in 0x2B820..0x2CEAF) ||
            (cp in 0xF900..0xFAFF) || (cp in 0x2F800..0x2FA1F)
}
