package com.zhishi.probe

import android.content.Context
import android.graphics.Bitmap
import android.os.SystemClock
import android.util.Log
import com.tom_roush.pdfbox.android.PDFBoxResourceLoader
import com.tom_roush.pdfbox.pdmodel.PDDocument
import com.tom_roush.pdfbox.pdmodel.PDPage
import com.tom_roush.pdfbox.pdmodel.PDResources
import com.tom_roush.pdfbox.pdmodel.graphics.image.PDImageXObject
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * PDF 内嵌图片提取：PDFBox 的 Android 移植版（`com.tom-roush:pdfbox-android`）。
 *
 * 为什么需要它：桌面端用 PyMuPDF 的 `page.get_images()` + `extract_image()` 抽图，
 * 而 Android 上装不了 PyMuPDF；pdfminer.six 虽然纯 Python 能跑，但**提不到图**
 * （实测一本 480 页的习题册：PyMuPDF 168 张，pdfminer 0 张）。
 * PDFBox-android 去掉了 java.awt 依赖，`PDImageXObject.getImage()` 直接返回
 * `android.graphics.Bitmap`，正好接上。
 *
 * 用法（Python / Chaquopy，见 backend/src/services/parser.py）：
 * ```python
 * PdfImageExtractor = jclass("com.zhishi.probe.PdfImageExtractor")
 * PdfImageExtractor.ensureInitialized(context)          # 可选，best-effort
 * raw = PdfImageExtractor.extractImagesJson(pdf_path, out_dir, 32)
 * # raw = '[{"page":3,"file":"p3_1.jpg","w":258,"h":258,"y":0.0}, ...]'
 * ```
 *
 * 为什么跨语言传 JSON 而不是数组/对象：Chaquopy 传 `Array<Bitmap>` 之类要自己
 * 做 jarray + 逐字段读，还得处理 Java 集合类型；图片本体走文件、元数据走 JSON
 * 字符串，两边都简单，且出错时 Python 侧 `json.loads` 失败就自然降级成 `{}`。
 *
 * 所有对外方法都带 `@JvmStatic`：Kotlin 的 object 默认只有 INSTANCE 实例方法，
 * `jclass(...).extractImagesJson(...)` 会找不到（和 OnnxEmbedder 同样的坑）。
 */
object PdfImageExtractor {

    private const val TAG = "PdfImageExtractor"

    /** 存 JPEG 的质量。85 对课本插图（函数图像、几何图）足够，体积也压得住。 */
    private const val JPEG_QUALITY = 85

    /**
     * 串行锁：PDFBox 内部有进程级静态状态（`PDFBoxResourceLoader` 的资源加载器、
     * 字体缓存、全局配置），多线程同时 load 两个 PDF 偶发怪问题。
     * 上传解析本来就是低频操作，串行化没有性能损失。
     */
    private val lock = Any()

    /** 由 [ensureInitialized] 记下来，[extractImagesJson] 里补一次 init 用。 */
    @Volatile
    private var appContext: Context? = null

    /**
     * 自己记一个「已初始化」标记，而不是问 `PDFBoxResourceLoader.isReady()`：
     * 那个方法在不同版本的移植里签名不稳，`init()` 本身也只是存一下 Context，
     * 重复调用无害，用本地标记更省心。
     */
    @Volatile
    private var resourceLoaderReady = false

    // ---------------------------------------------------------------- 初始化

    /**
     * 初始化 PDFBox 的资源加载器（字体 / ICC profile 从 APK 的 assets 里读）。
     *
     * **提图本身基本不需要它**（`getImage()` 走 BitmapFactory / 内置解码器），
     * 但某些 PDF 的 `/SMask`、内嵌字体在 `load()` 阶段会被碰一下，初始化一次更保险。
     * 失败只记日志：宁可少几张图，也不能让整个解析挂掉。
     *
     * 幂等，可以重复调。传 `null` 时如果之前记过 Context 就复用，否则直接跳过。
     */
    @JvmStatic
    fun ensureInitialized(context: Context?) {
        if (context != null) {
            appContext = context.applicationContext ?: context
        }
        val ctx = appContext ?: return
        if (resourceLoaderReady) return
        try {
            PDFBoxResourceLoader.init(ctx)
            resourceLoaderReady = true
            Log.i(TAG, "PDFBoxResourceLoader 初始化完成")
        } catch (t: Throwable) {
            // NoClassDefFoundError 之类也在这里兜住：提图仍然可以尝试
            Log.w(
                TAG,
                "PDFBoxResourceLoader.init 失败（提图通常不受影响）：" + describe(t),
                t,
            )
        }
    }

    // ------------------------------------------------------------------ 提图

    /**
     * 提取 PDF 每页的内嵌图片，存到 [outDir]，返回 JSON 描述。
     *
     * @param pdfPath PDF 文件路径（**真实文件**，不是 assets / content:// URI）
     * @param outDir 图片输出目录（不存在会自动创建）
     * @param minSize 宽或高小于这个值的图跳过，默认 32
     * @return JSON 数组字符串，每项 `{"page":3,"file":"p3_1.jpg","w":258,"h":258,"y":0.0}`。
     *         出错一律返回 `"[]"`（**不抛异常**，让 Python 侧能干净降级）。
     */
    @JvmStatic
    @JvmOverloads
    fun extractImagesJson(pdfPath: String, outDir: String, minSize: Int = 32): String {
        val startedAt = SystemClock.elapsedRealtime()
        val result = JSONArray()

        synchronized(lock) {
            try {
                val pdfFile = File(pdfPath)
                if (!pdfFile.isFile) {
                    Log.w(TAG, "PDF 文件不存在：$pdfPath")
                    return "[]"
                }
                val dir = File(outDir)
                if (!dir.isDirectory && !dir.mkdirs() && !dir.isDirectory) {
                    Log.w(TAG, "无法创建输出目录：$outDir")
                    return "[]"
                }
                // 之前没 init 过就顺手补一次（没记过 Context 就跳过）
                ensureInitialized(null)

                // .use{} = try/finally + close()：480 页的 PDDocument 会一直占着
                // 文件句柄和解析缓存，异常路径上也必须关掉
                PDDocument.load(pdfFile).use { doc ->
                    val pageCount = doc.numberOfPages
                    Log.i(
                        TAG,
                        "开始提图：${pdfFile.name}（${pdfFile.length() / 1024} KB，" +
                            "$pageCount 页，minSize=$minSize）",
                    )

                    var saved = 0
                    var skipped = 0
                    for (pageIndex in 0 until pageCount) {
                        val page: PDPage = try {
                            doc.getPage(pageIndex)
                        } catch (t: Throwable) {
                            Log.w(TAG, "第 ${pageIndex + 1} 页读不出来：${describe(t)}")
                            continue
                        }
                        val resources: PDResources = page.resources ?: continue
                        val names = resources.xObjectNames ?: continue

                        // 页内图片序号：只对**成功存盘**的图递增，文件名永远连续
                        var imgIndex = 0
                        for (name in names) {
                            try {
                                val xobj = resources.getXObject(name)
                                if (xobj !is PDImageXObject) continue

                                val w = xobj.width
                                val h = xobj.height
                                if (w < minSize || h < minSize) {
                                    skipped++
                                    continue
                                }

                                val fileName = "p${pageIndex + 1}_${imgIndex + 1}.jpg"
                                // 一张一张来：xobj.image 会解出一整个 Bitmap
                                // （1000×1000 就是 4MB），存完立刻 recycle，
                                // 避免大 PDF 把堆顶爆
                                if (!saveJpeg(xobj, File(dir, fileName))) {
                                    skipped++
                                    continue
                                }
                                imgIndex++
                                saved++

                                result.put(
                                    JSONObject().apply {
                                        put("page", pageIndex + 1)
                                        put("file", fileName)
                                        put("w", w)
                                        put("h", h)
                                        // y 恒 0.0：PDFBox 拿图片在页面上的位置要自己
                                        // 解析内容流（PDFStreamEngine 子类 + 变换矩阵），
                                        // 这一版不做。Python 侧只用它排序，提取顺序
                                        // （资源字典顺序）稳定即可 —— kb.py 本来就是
                                        // 把图插到该页正文末尾的。
                                        put("y", 0.0)
                                    },
                                )
                            } catch (t: Throwable) {
                                // 单张坏图（解码失败 / OOM / 加密对象）不能毁掉整篇
                                skipped++
                                Log.w(
                                    TAG,
                                    "第 ${pageIndex + 1} 页的图片「$name」处理失败：" +
                                        describe(t),
                                )
                            }
                        }

                        // 长 PDF 给个进度，logcat 里能看出卡在哪一页
                        if ((pageIndex + 1) % 20 == 0 || pageIndex == pageCount - 1) {
                            Log.i(
                                TAG,
                                "进度 ${pageIndex + 1}/$pageCount 页，已存 $saved 张，" +
                                    "跳过 $skipped 张",
                            )
                        }
                    }

                    Log.i(
                        TAG,
                        "提图完成：$pageCount 页，存 $saved 张，跳过 $skipped 张，" +
                            "耗时 ${SystemClock.elapsedRealtime() - startedAt}ms",
                    )
                }
            } catch (t: Throwable) {
                // 坏 PDF / 加密 PDF / 内存不足：返回空数组，
                // Python 侧当作「这篇没有内嵌图」，文本照常解析
                Log.e(TAG, "提图失败，返回空结果：${describe(t)}", t)
                return "[]"
            }
        }

        return result.toString()
    }

    // ---------------------------------------------------------------- 内部

    /**
     * 解一张图并压成 JPEG 存盘。成功返回 true。
     *
     * `PDImageXObject.getImage()` 在 pdfbox-android 里返回 `android.graphics.Bitmap`
     * （桌面版 PDFBox 返回 `java.awt.image.BufferedImage`，这是两者唯一的实质差别）。
     */
    private fun saveJpeg(xobj: PDImageXObject, target: File): Boolean {
        val bitmap: Bitmap = xobj.image ?: return false
        return try {
            target.outputStream().use { out ->
                bitmap.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, out)
            }
        } finally {
            // 一定要 recycle：Bitmap 的像素内存在 Java 堆之外，等 GC 太慢
            bitmap.recycle()
        }
    }

    private fun describe(t: Throwable): String = "${t.javaClass.simpleName}: ${t.message}"
}
