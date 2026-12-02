package com.zhishi.probe

import android.annotation.SuppressLint
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.chaquo.python.Python
import com.chaquo.python.android.AndroidPlatform
import java.net.HttpURLConnection
import java.net.URL

/**
 * 知拾 Android 壳：Chaquopy 起 Python 后端 → WebView 加载本地前端。
 *
 * 流程：
 * 1. Python.start() + import server
 * 2. server.start_in_thread() 在后台线程起 uvicorn（127.0.0.1:17777）
 * 3. 轮询 /health 直到通
 * 4. WebView 加载 http://127.0.0.1:17777 —— 页面就是后端托管的 dist，
 *    同源，所以登录 / 写操作 / 上传全部照常（和现在的远程壳一个原理）
 */
class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private val main = Handler(Looper.getMainLooper())

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        webView = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = false
            // 本地回环是 http，需要放行明文（manifest 里也开了 usesCleartextTraffic）
            settings.mixedContentMode = android.webkit.WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
            webViewClient = WebViewClient()
        }

        // Android 15+ 强制 edge-to-edge：应用全屏绘制，内容会顶到状态栏/导航栏下面。
        // setDecorFitsSystemWindows(true) 在 API 35+ 已失效，只能自己吃 insets。
        //
        // 沉浸式：隐藏**状态栏**（顶部时间/电量），保留导航栏（底部手势条）。
        // 用户从屏幕顶部下滑时状态栏临时出现（BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE）。
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowInsetsControllerCompat(window, window.decorView).apply {
            hide(WindowInsetsCompat.Type.statusBars())
            systemBarsBehavior =
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        }

        // WebView 只避开「刘海 / 挖孔」和「导航栏」：
        // 状态栏已隐藏，systemBars().top 会是 0，但 displayCutout 仍是真实高度，
        // 取两者最大值才不会让内容钻到摄像头下面。
        ViewCompat.setOnApplyWindowInsetsListener(webView) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            val cutout = insets.getInsets(WindowInsetsCompat.Type.displayCutout())
            view.setPadding(
                maxOf(bars.left, cutout.left),
                maxOf(bars.top, cutout.top),
                maxOf(bars.right, cutout.right),
                maxOf(bars.bottom, cutout.bottom),
            )
            insets
        }

        setContentView(webView)

        webView.loadData(
            "<html><body style='font-family:sans-serif;padding:24px'>" +
                "<h3>知拾正在启动…</h3><p id='s'>准备 Python 运行时</p></body></html>",
            "text/html",
            "utf-8",
        )

        // Python 启动要几百毫秒，别放主线程
        Thread {
            try {
                if (!Python.isStarted()) {
                    Python.start(AndroidPlatform(this))
                }
                val py = Python.getInstance()
                val server = py.getModule("server")
                val info = server.callAttr("start_in_thread").toString()
                Log.i(TAG, "Python 服务已启动: $info")

                // ---- TODO(onnx): 本地向量嵌入初始化（示例，暂未启用）----
                // 位置说明：放在 uvicorn 起线程之后 —— 解压 90MB 模型 + 建 ONNX 会话要
                // 1~3 秒，既不能挡主线程，也不该拖慢 Python 服务启动。
                // 幂等：Python 侧 embedder.py 发现没初始化会自己再调一次；失败也不影响
                // 后端起来（语义检索会降级成关键词检索）。
                // 详见 android-probe/README-onnx.md
                //
                // runCatching {
                //     OnnxEmbedder.init(applicationContext)
                // }.onFailure { e ->
                //     Log.w(TAG, "OnnxEmbedder 初始化失败，语义检索将降级", e)
                // }

                main.post { setStatus("等待后端就绪…") }
                waitForHealth()
            } catch (e: Throwable) {
                Log.e(TAG, "启动失败", e)
                main.post { setStatus("启动失败: ${e.javaClass.simpleName}: ${e.message}") }
            }
        }.start()
    }

    /**
     * 轮询 /health，通了就加载页面。
     *
     * **整个过程必须在后台线程**：Android 3.0+ 禁止主线程做网络请求，
     * 抛 NetworkOnMainThreadException。之前用 main.postDelayed 递归，
     * 第二次起就跑在主线程上，被 catch 成「false」→ 永远等不到。
     */
    private fun waitForHealth() {
        Thread {
            val maxAttempts = 60  // 60 × 500ms = 30 秒
            for (attempt in 1..maxAttempts) {
                val ok = try {
                    val conn = URL("http://127.0.0.1:17777/health")
                        .openConnection() as HttpURLConnection
                    conn.connectTimeout = 800
                    conn.readTimeout = 800
                    val code = conn.responseCode
                    conn.disconnect()
                    code == 200
                } catch (e: Exception) {
                    false
                }

                if (ok) {
                    Log.i(TAG, "后端就绪（第 $attempt 次探测），加载前端")
                    main.post { webView.loadUrl("http://127.0.0.1:17777") }
                    return@Thread
                }

                val n = attempt
                main.post { setStatus("等待后端就绪…（第 $n 次探测）") }
                Thread.sleep(500)
            }
            main.post {
                setStatus("后端 30 秒没起来，检查 logcat 里的 zhishi-android")
                Toast.makeText(this, "后端启动超时", Toast.LENGTH_LONG).show()
            }
        }.start()
    }

    private fun setStatus(text: String) {
        val html = "<html><body style='font-family:sans-serif;padding:24px'>" +
            "<h3>知拾正在启动…</h3><p>$text</p></body></html>"
        webView.loadData(html, "text/html", "utf-8")
    }

    override fun onDestroy() {
        main.removeCallbacksAndMessages(null)
        super.onDestroy()
    }

    companion object {
        private const val TAG = "zhishi-android"
    }
}
