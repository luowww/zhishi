package com.zhishi.probe

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Log
import androidx.core.content.FileProvider
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Android 端自动更新：检查清单 → 后台下载 APK → 校验大小与 SHA-256 → 状态变为 ready →
 * 用户点击「立即安装」后通过 FileProvider 调起系统安装器覆盖安装。
 *
 * 状态 JSON 与桌面端 `UpdateCard` 的 `UpdateState` 对齐（status / currentVersion / latestVersion /
 * updateType / progress / notes / error / checkedAt），WebView 侧由 assets/update-bridge.js
 * 包装成 window.zhishi 的 Promise 桥。
 *
 * 约束：
 * - 更新清单地址默认 https://bamborder.com/zhishi-updates/android/latest.json，
 *   可用 Gradle 属性 zhishiUpdateManifestUrl 覆盖（本地调试）。
 * - 每次冷启动后延迟 5 秒检查一次，之后每 6 小时检查一次；同一时间只跑一个检查/下载任务。
 * - APK 缓存在 cacheDir/updates，不占用户数据；替换安装依赖签名一致
 *   （仓库固定 debug.keystore，不要更换签名，否则只能卸载重装）。
 * - 清单的 version_code 是整数且必须严格大于当前 BuildConfig.VERSION_CODE 才算有更新；
 *   发布新包时必须递增 versionCode。
 */
class AppUpdater(private val appContext: Context) {

    private val context = appContext.applicationContext
    private val lock = Any()

    @Volatile
    private var state: JSONObject = baseState()

    @Volatile
    private var readyApk: File? = null

    @Volatile
    private var pendingInstall = false

    private val busy = AtomicBoolean(false)

    /** 状态变化通知（可能在后台线程回调，接入方自行切主线程）。 */
    var onStateChanged: ((JSONObject) -> Unit)? = null

    private fun baseState(): JSONObject = JSONObject().apply {
        put("supported", true)
        put("platform", "android")
        put("status", "idle")
        put("currentVersion", BuildConfig.VERSION_NAME)
        put("currentVersionCode", BuildConfig.VERSION_CODE)
        put("updateType", "apk")
        put("notes", "")
        put("highlights", JSONArray())
        put("releases", JSONArray())
        put("error", "")
        put("progress", JSONObject.NULL)
    }

    fun snapshot(): JSONObject {
        synchronized(lock) {
            return JSONObject(state.toString())
        }
    }

    private fun update(block: (JSONObject) -> Unit) {
        val copy: JSONObject
        synchronized(lock) {
            val next = JSONObject(state.toString())
            block(next)
            state = next
            copy = JSONObject(next.toString())
        }
        onStateChanged?.invoke(copy)
    }

    private fun manifestUrl(): String {
        val configured = BuildConfig.UPDATE_MANIFEST_URL.trim()
        return if (configured.isNotEmpty()) configured else DEFAULT_MANIFEST_URL
    }

    /** 手动或自动触发检查；若已有检查/下载任务在跑则直接忽略。 */
    fun check() {
        if (!busy.compareAndSet(false, true)) return
        update {
            it.put("status", "checking")
            it.put("error", "")
            it.put("progress", JSONObject.NULL)
        }
        Thread {
            try {
                val manifest = fetchManifest()
                val latestCode = manifest.optInt("version_code", 0)
                val latestName = manifest.optString("version_name", "")
                val notes = manifest.optString("notes", "")
                val highlights = parseHighlights(manifest.optJSONArray("highlights"))
                val releases = parseReleases(manifest.optJSONArray("releases"))
                if (latestName.isEmpty() || latestCode <= 0) {
                    throw IllegalStateException("更新清单缺少版本信息")
                }
                if (latestCode <= BuildConfig.VERSION_CODE) {
                    update {
                        it.put("status", "up-to-date")
                        it.put("checkedAt", nowIso())
                        it.put("latestVersion", latestName)
                        it.put("notes", "")
                        it.put("highlights", JSONArray())
                        it.put("releases", JSONArray())
                        it.put("error", "")
                        it.put("progress", JSONObject.NULL)
                    }
                    Log.i(TAG, "no update: current=${currentVersionLabel()} latest=$latestName code=$latestCode")
                    return@Thread
                }

                val apk = manifest.optJSONObject("apk")
                    ?: throw IllegalStateException("更新清单缺少 apk 字段")
                val url = apk.optString("url", "")
                if (url.isEmpty()) throw IllegalStateException("更新清单缺少安装包地址")
                val expectedSha = apk.optString("sha256", "").trim().lowercase(Locale.ROOT)
                val expectedSize = apk.optLong("size", 0L)
                if (!EXPECTED_SHA256.matches(expectedSha)) {
                    throw IllegalStateException("更新清单缺少有效的 SHA-256 校验值")
                }
                if (expectedSize <= 0L) {
                    throw IllegalStateException("更新清单缺少有效的安装包大小")
                }
                if (expectedSize > MAX_APK_BYTES) {
                    throw IllegalStateException("安装包体积超出上限（$expectedSize 字节）")
                }
                val target = apkFile(latestName, latestCode)

                val existing = readyApk
                if (existing != null && existing.absolutePath == target.absolutePath &&
                    verifyFile(existing, expectedSize, expectedSha)
                ) {
                    update {
                        it.put("status", "ready")
                        it.put("latestVersion", latestName)
                        it.put("latestVersionCode", latestCode)
                        it.put("notes", notes)
                        it.put("highlights", highlights)
                        it.put("releases", releases)
                        it.put("error", "")
                        it.put("checkedAt", nowIso())
                        it.put("progress", JSONObject().put("received", existing.length())
                            .put("total", existing.length()).put("percent", 100))
                    }
                    return@Thread
                }

                downloadAndVerify(
                    url = url,
                    expectedSha = expectedSha,
                    expectedSize = expectedSize,
                    target = target,
                    latestName = latestName,
                    latestCode = latestCode,
                    notes = notes,
                    highlights = highlights,
                    releases = releases,
                )
            } catch (e: Exception) {
                Log.w(TAG, "check update failed", e)
                update {
                    it.put("status", "error")
                    it.put("error", describeError(e))
                    it.put("checkedAt", nowIso())
                    it.put("progress", JSONObject.NULL)
                }
            } finally {
                busy.set(false)
            }
        }.start()
    }

    private fun fetchManifest(): JSONObject {
        val conn = openConnection(manifestUrl())
        try {
            val code = conn.responseCode
            if (code !in 200..299) throw IllegalStateException("检查更新失败：HTTP $code")
            val body = conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
            val json = JSONObject(body)
            val pkg = json.optString("package", "")
            if (pkg.isNotEmpty() && pkg != context.packageName) {
                throw IllegalStateException("更新清单包名不匹配")
            }
            return json
        } finally {
            conn.disconnect()
        }
    }

    private fun downloadAndVerify(
        url: String,
        expectedSha: String,
        expectedSize: Long,
        target: File,
        latestName: String,
        latestCode: Int,
        notes: String,
        highlights: JSONArray,
        releases: JSONArray,
    ) {
        val dir = target.parentFile ?: File(context.cacheDir, "updates")
        dir.mkdirs()
        // 清理旧版本缓存，避免更新包长期占用 cache
        dir.listFiles()?.forEach { file ->
            if (file.name != target.name && (file.name.endsWith(".apk") || file.name.endsWith(".part"))) {
                file.delete()
            }
        }
        val part = File(dir, target.name + ".part")
        if (part.exists()) part.delete()

        update {
            it.put("status", "downloading")
            it.put("latestVersion", latestName)
            it.put("latestVersionCode", latestCode)
            it.put("notes", notes)
            it.put("highlights", highlights)
            it.put("releases", releases)
            it.put("error", "")
            it.put("checkedAt", nowIso())
            it.put("progress", JSONObject().put("received", 0L)
                .put("total", maxOf(expectedSize, 0L)).put("percent", 0))
        }

        var conn: HttpURLConnection? = null
        try {
            conn = openConnection(url)
            val code = conn.responseCode
            if (code !in 200..299) throw IllegalStateException("下载安装包失败：HTTP $code")
            val contentLength = conn.contentLengthLong
            if (contentLength > MAX_APK_BYTES) {
                throw IllegalStateException("安装包体积超出上限（$contentLength 字节）")
            }
            val total = expectedSize

            conn.inputStream.use { input ->
                FileOutputStream(part).use { output ->
                    val buf = ByteArray(64 * 1024)
                    var received = 0L
                    var lastEmit = 0L
                    while (true) {
                        val n = input.read(buf)
                        if (n <= 0) break
                        received += n
                        if (received > expectedSize) {
                            throw IllegalStateException("安装包大小超出预期（期望 $expectedSize 字节）")
                        }
                        output.write(buf, 0, n)
                        val now = System.currentTimeMillis()
                        if (now - lastEmit >= 300L) {
                            lastEmit = now
                            val percent = if (total > 0L) {
                                (received * 100 / total).toInt().coerceIn(0, 99)
                            } else {
                                0
                            }
                            update {
                                it.put("progress", JSONObject()
                                    .put("received", received)
                                    .put("total", if (total > 0L) total else received)
                                    .put("percent", percent))
                            }
                        }
                    }
                    output.fd.sync()
                }
            }

            if (part.length() != expectedSize) {
                throw IllegalStateException("安装包大小不匹配（期望 $expectedSize，实际 ${part.length()}）")
            }
            val actualSha = sha256(part)
            if (actualSha != expectedSha) {
                throw IllegalStateException("安装包校验失败（sha256 不匹配）")
            }
            if (target.exists()) target.delete()
            if (!part.renameTo(target)) throw IllegalStateException("无法保存安装包")
            readyApk = target
            update {
                it.put("status", "ready")
                it.put("latestVersion", latestName)
                it.put("latestVersionCode", latestCode)
                it.put("notes", notes)
                it.put("highlights", highlights)
                it.put("releases", releases)
                it.put("error", "")
                it.put("progress", JSONObject().put("received", target.length())
                    .put("total", target.length()).put("percent", 100))
            }
            Log.i(TAG, "update downloaded: ${target.absolutePath} ($actualSha, ${target.length()} bytes)")
        } catch (e: Exception) {
            part.delete()
            Log.w(TAG, "download update failed", e)
            update {
                it.put("status", "error")
                it.put("error", describeError(e))
                it.put("notes", notes)
                it.put("highlights", highlights)
                it.put("releases", releases)
                it.put("progress", JSONObject.NULL)
            }
        } finally {
            conn?.disconnect()
        }
    }

    /**
     * 只允许 HTTPS；不自动跟随重定向，逐跳校验协议，最多 3 跳，
     * 避免被重定向到明文 HTTP 或无限跳转。
     */
    private fun openConnection(url: String): HttpURLConnection {
        var current = url
        var hops = 0
        while (true) {
            val parsed = try {
                URL(current)
            } catch (e: Exception) {
                throw IllegalStateException("更新地址无效")
            }
            if (!parsed.protocol.equals("https", ignoreCase = true)) {
                throw IllegalStateException("更新地址必须使用 HTTPS")
            }
            val conn = (parsed.openConnection() as HttpURLConnection).apply {
                connectTimeout = 15_000
                readTimeout = 30_000
                instanceFollowRedirects = false
                setRequestProperty("Cache-Control", "no-cache")
                setRequestProperty("Accept", "application/json, application/octet-stream")
                setRequestProperty("User-Agent", "zhishi-android/${BuildConfig.VERSION_NAME}")
            }
            val code = conn.responseCode
            if (code in 300..399 && code != 304) {
                val location = conn.getHeaderField("Location")
                conn.disconnect()
                if (location.isNullOrBlank()) throw IllegalStateException("更新请求重定向缺少地址")
                if (hops >= MAX_REDIRECTS) throw IllegalStateException("更新请求重定向次数过多")
                current = URL(parsed, location).toString()
                hops += 1
                continue
            }
            return conn
        }
    }

    /**
     * 点击「立即安装」：Android 8+ 首次需在系统设置允许本应用安装未知来源应用。
     * 返回 `{ok, message}`，由 JS 桥同步返回给前端。
     */
    fun install(activity: Activity): JSONObject {
        val apk = readyApk?.takeIf { it.isFile }
            ?: return JSONObject().put("ok", false).put("message", "尚未下载新版本安装包，请先检查更新")
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            !activity.packageManager.canRequestPackageInstalls()
        ) {
            pendingInstall = true
            return try {
                activity.startActivity(
                    Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:${activity.packageName}"),
                    )
                )
                JSONObject().put("ok", true).put("message", "请在系统设置中允许安装未知应用，返回后继续安装")
            } catch (e: Exception) {
                pendingInstall = false
                Log.w(TAG, "open unknown sources settings failed", e)
                JSONObject().put("ok", false).put("message", "无法打开安装权限设置：${e.message}")
            }
        }
        pendingInstall = false
        return launchInstaller(activity, apk)
    }

    /** 从「未知来源应用」设置返回后调用：若已授权则继续调起系统安装器。 */
    fun resumeInstallIfPending(activity: Activity): JSONObject? {
        if (!pendingInstall) return null
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            !activity.packageManager.canRequestPackageInstalls()
        ) {
            return null
        }
        pendingInstall = false
        val apk = readyApk?.takeIf { it.isFile }
            ?: return JSONObject().put("ok", false).put("message", "安装包已不存在，请重新检查更新")
        return launchInstaller(activity, apk)
    }

    private fun launchInstaller(activity: Activity, apk: File): JSONObject {
        return try {
            val uri = FileProvider.getUriForFile(
                activity,
                "${activity.packageName}.fileprovider",
                apk,
            )
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            activity.startActivity(intent)
            JSONObject().put("ok", true).put("message", "已打开系统安装器")
        } catch (e: Exception) {
            Log.w(TAG, "launch installer failed", e)
            JSONObject().put("ok", false).put("message", "无法调起系统安装器：${e.message}")
        }
    }

    private fun apkFile(versionName: String, versionCode: Int): File {
        val safe = versionName.replace(Regex("[^A-Za-z0-9._-]"), "_").ifEmpty { "update" }
        val dir = File(context.cacheDir, "updates").apply { mkdirs() }
        return File(dir, "zhishi-android-$safe-$versionCode.apk")
    }

    private fun verifyFile(file: File, expectedSize: Long, expectedSha: String): Boolean {
        if (!file.isFile) return false
        if (expectedSize <= 0L || file.length() != expectedSize) return false
        if (!EXPECTED_SHA256.matches(expectedSha)) return false
        if (sha256(file) != expectedSha) return false
        return true
    }

    private fun sha256(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buf = ByteArray(64 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                digest.update(buf, 0, n)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    private fun describeError(e: Exception): String = when (e) {
        is java.net.UnknownHostException -> "网络不可用，请检查网络连接"
        is java.net.SocketTimeoutException -> "检查更新超时，请检查网络连接"
        is java.net.ConnectException -> "无法连接更新服务器，请检查网络连接"
        else -> e.message ?: e.javaClass.simpleName
    }

    /**
     * 清单 highlights 只接受 {type, text}：type 不在白名单内归为 note，text 为空则跳过。
     * 与桌面端 decideUpdate 透传的结构一致；老清单没有该字段时返回空数组，前端按 notes 兜底。
     */
    private fun parseHighlights(raw: JSONArray?): JSONArray {
        val out = JSONArray()
        if (raw == null) return out
        for (i in 0 until raw.length()) {
            val item = raw.optJSONObject(i) ?: continue
            val text = item.optString("text", "").trim()
            if (text.isEmpty()) continue
            val type = item.optString("type", "note").trim().lowercase(Locale.ROOT)
            val normalized = if (type in VALID_HIGHLIGHT_TYPES) type else "note"
            out.put(JSONObject().put("type", normalized).put("text", text))
        }
        return out
    }

    /** 清单 releases：[{version, date?, highlights[]}]，version 缺失的条目整条丢弃。 */
    private fun parseReleases(raw: JSONArray?): JSONArray {
        val out = JSONArray()
        if (raw == null) return out
        for (i in 0 until raw.length()) {
            val item = raw.optJSONObject(i) ?: continue
            val version = item.optString("version", "").trim()
            if (version.isEmpty()) continue
            val entry = JSONObject().put("version", version)
            val date = item.optString("date", "").trim()
            if (date.isNotEmpty()) entry.put("date", date)
            entry.put("highlights", parseHighlights(item.optJSONArray("highlights")))
            out.put(entry)
        }
        return out
    }

    private fun currentVersionLabel(): String = "${BuildConfig.VERSION_NAME}(${BuildConfig.VERSION_CODE})"

    private fun nowIso(): String {
        val fmt = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss'Z'", Locale.US)
        fmt.timeZone = TimeZone.getTimeZone("UTC")
        return fmt.format(Date())
    }

    companion object {
        private const val TAG = "zhishi-android"

        const val DEFAULT_MANIFEST_URL = "https://bamborder.com/zhishi-updates/android/latest.json"
        const val UPDATE_INITIAL_DELAY_MS = 5_000L
        const val UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000L
        const val MAX_REDIRECTS = 3
        /** 安装包体积上限（当前 APK 约 100–200MB，400MB 足够且能挡住异常清单） */
        const val MAX_APK_BYTES = 400L * 1024 * 1024
        val EXPECTED_SHA256 = Regex("^[0-9a-f]{64}$")
        val VALID_HIGHLIGHT_TYPES = setOf("new", "improve", "fix", "note")
    }
}
