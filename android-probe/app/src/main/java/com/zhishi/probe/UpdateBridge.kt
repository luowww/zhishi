package com.zhishi.probe

import android.webkit.JavascriptInterface
import org.json.JSONObject
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * WebView JS 桥（注入名 `window.ZhishiAndroidNative`）。
 *
 * 直接返回 JSON 字符串；Promise 包装与 window.zhishi 适配在 assets/update-bridge.js。
 * 注意 addJavascriptInterface 的方法运行在 WebView 的 JavaBridge 线程，
 * 调起 Activity/系统安装器必须切回主线程。
 */
class UpdateBridge(private val activity: MainActivity) {

    @JavascriptInterface
    fun getState(): String = activity.updater.snapshot().toString()

    @JavascriptInterface
    fun check(): Boolean {
        activity.updater.check()
        return true
    }

    @JavascriptInterface
    fun install(): String {
        val latch = CountDownLatch(1)
        val result = AtomicReference(
            JSONObject().put("ok", false).put("message", "安装请求超时")
        )
        activity.runOnUiThread {
            try {
                result.set(activity.updater.install(activity))
            } catch (e: Exception) {
                result.set(JSONObject().put("ok", false).put("message", "安装失败：${e.message}"))
            } finally {
                latch.countDown()
            }
        }
        latch.await(3, TimeUnit.SECONDS)
        return result.get().toString()
    }
}
