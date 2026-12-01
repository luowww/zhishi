package com.zhishi.probe

import android.os.Bundle
import android.util.Log
import android.widget.ScrollView
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import com.chaquo.python.Python
import com.chaquo.python.android.AndroidPlatform

/**
 * Chaquopy 探测：把「我们的后端依赖能不能装、能不能 import」的结论打到界面上。
 *
 * 不追求能跑完整的 FastAPI 服务，只验证：
 * 1. Chaquopy 能把 CPython 3.12 装进 APK
 * 2. pip 声明的那批包能下载、能 import
 * 3. 顺便试一下 SQLite FTS5（替代 chromadb 的关键）
 * 4. Python 能不能调 Kotlin（以后 ONNX 嵌入要用）
 */
class MainActivity : AppCompatActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val text = TextView(this).apply {
            textSize = 12f
            setPadding(24, 24, 24, 24)
        }
        setContentView(ScrollView(this).apply { addView(text) })

        if (!Python.isStarted()) {
            Python.start(AndroidPlatform(this))
        }

        val sb = StringBuilder()
        sb.appendLine("=== Chaquopy 探测 ===")
        sb.appendLine("Python: ${Python.getPlatform()}")
        sb.appendLine()

        try {
            val py = Python.getInstance()
            val probe = py.getModule("probe")

            // 1) 逐个 import，记录成功/失败
            sb.appendLine("--- 依赖 import ---")
            sb.appendLine(probe.callAttr("check_imports").toString())

            // 2) SQLite FTS5（中文分词 + 全文检索）
            sb.appendLine()
            sb.appendLine("--- SQLite FTS5 ---")
            sb.appendLine(probe.callAttr("check_fts5").toString())

            // 3) Python 调 Kotlin（以后 ONNX 嵌入走这条路）
            sb.appendLine()
            sb.appendLine("--- Python → Kotlin 桥 ---")
            sb.appendLine(probe.callAttr("check_kotlin_bridge").toString())

        } catch (e: Throwable) {
            sb.appendLine("探测失败: ${e.javaClass.simpleName}: ${e.message}")
            Log.e("zhishi-probe", "probe failed", e)
        }

        text.text = sb.toString()
        Log.i("zhishi-probe", sb.toString())
    }

    /** Python 会调这个，验证「Python → Kotlin」方向通不通 */
    fun kotlinEcho(message: String): String = "Kotlin 收到: $message"
}
