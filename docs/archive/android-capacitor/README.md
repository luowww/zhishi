> **历史归档（2026-12 核对）**：这是已废弃的 **Capacitor 远程壳**方案（旧 CI `.github/workflows/android-apk.yml`，已删除）。
> 当前正式 Android APK 是 **Chaquopy 独立包**：内嵌 FastAPI 后端、前端和 ONNX，WebView 加载本机后端；
> 构建入口是 `.github/workflows/android-chaquopy-probe.yml`，当前说明见 [README.md](../../../README.md) 的「打包成 Android APK」。
> 本文仅用于追溯旧方案，不要按它构建当前 APK。
>
# 知拾 Android APK 生成技术方案

> 版本：v1（对应仓库当前实现）
> 适用：知拾（Zhishi）个人学习助手
> 结论先行：**APK 里没有前端代码，只有一个 WebView 和一个后端地址。**

---

## 1. 一句话说清

知拾的 APK 用 **Capacitor 8** 打包，但**不使用**「把前端产物打进 APK」的常规离线方案，而是用 Capacitor 的
`server.url` 配置做**同源远程壳**：

```
┌─────────────────────────────────────────┐
│  APK（约几 MB，几乎只有图标和壳）          │
│  ┌───────────────────────────────────┐  │
│  │  MainActivity extends BridgeActivity│  │
│  │  ┌─────────────────────────────┐  │  │
│  │  │  Android WebView            │  │  │
│  │  │  直接 loadUrl(后端地址)      │  │  │
│  │  │  → 加载的就是后端托管的 React │  │  │
│  │  └─────────────────────────────┘  │  │
│  └───────────────────────────────────┘  │
└─────────────────────────────────────────┘
                    │ 同源请求
                    ▼
        https://<你的后端>:17777
        （FastAPI + 已构建的 frontend/dist）
```

页面 origin **就是**后端 origin，所以登录、写操作、上传全部照常工作，**后端一行代码都不用改**。
后端更新后，打开 APK 就是最新版，不需要重新打包发版。

---

## 2. 为什么必须这么做（关键设计决策）

知拾的鉴权是「httpOnly Cookie + 同源校验」，实现在 `backend/src/main.py`：

```python
# 1) 会话靠 Cookie，SameSite=Lax
user = auth_service.resolve_session(db, request.cookies.get(auth_service.SESSION_COOKIE))

# 2) 所有写操作必须同源
if request.method in ("POST", "PUT", "PATCH", "DELETE"):
    origin = request.headers.get("origin")
    host = request.headers.get("host")
    if origin and host and urlparse(origin).netloc != host:
        return JSONResponse(status_code=403, content={"detail": "跨站请求被拒绝"})
```

如果按常规做法（dist 打进 APK，WebView origin 是 `https://localhost`，API 打远端），会同时踩两个坑：

| 问题 | 后果 |
|---|---|
| `SameSite=Lax` 的 Cookie 在跨站 XHR 中不发送 | 每个请求都 **401 未登录** |
| `Origin` 与 `Host` 不同 | 所有写操作 **403 跨站请求被拒绝** |

要修就得放开 CORS、改 Cookie 策略、关掉同源校验 —— 安全性和工作量都不划算。

**改用 `server.url` 把页面 origin 变成后端 origin，上述问题全部消失，后端零改动。**

这段取舍在 `frontend/capacitor.config.ts` 的注释里也写明了。

---

## 3. 涉及的文件（共 5 处）

| 文件 | 作用 |
|---|---|
| `frontend/capacitor.config.ts` | Capacitor 配置，注入后端地址（**核心**） |
| `frontend/package.json` | `@capacitor/*` 依赖 8.5.3，以及 `cap:add` / `cap:sync` 脚本 |
| `frontend/resources/icon.png` / `splash.png` | 图标（1024）与启动图（2732）源素材 |
| `.github/workflows/android-apk.yml` | GitHub Actions 一键出包（当前主要出包方式） |
| `frontend/scripts/enable-android-cleartext.mjs` | 明文 HTTP 补丁脚本。**知拾用 HTTPS，实际不会执行**，见 §10 附注 |

本文件夹 `scripts/` 下是上述关键文件的**副本**，便于离线阅读。

---

## 4. 核心配置说明

`frontend/capacitor.config.ts` 全文只有 39 行，核心是这 9 行：

```ts
const serverUrl = (process.env.CAP_SERVER_URL || "").trim().replace(/\/+$/, "")

const config: CapacitorConfig = {
  appId: "com.zhishi.app",
  appName: "知拾",
  webDir: "dist",
  android: { backgroundColor: "#F3EFE6" },   // 与 PWA 纸色一致，避免启动闪白
}

if (serverUrl) {
  config.server = {
    url: serverUrl,
    cleartext: serverUrl.startsWith("http://"),  // 知拾用 https，此项恒为 false
  }
}
```

**关键点**

1. **地址在构建时注入，不写死进仓库** —— 通过环境变量 `CAP_SERVER_URL` 传入。
2. **必须用 `https://`** —— 知拾正式部署走 HTTPS（Caddy 自动签发证书）。用 https 时
   `cleartext` 自动为 `false`，WebView 直接信任公开证书，无需任何额外配置或内置 CA。

`cap add` / `cap sync` 时，Capacitor CLI 会把这份配置序列化成
`android/app/src/main/assets/capacitor.config.json`；运行时 `Bridge` 读取它：

```java
// @capacitor/android/.../Bridge.java
appUrlConfig = this.getServerUrl();   // 有 server.url 就用它
webView.loadUrl(appUrl);              // 否则用 getLocalUrl()（本地 assets/public）
```

`MainActivity` 是空类，所有行为都由配置驱动：

```java
public class MainActivity extends BridgeActivity {}
```

### 两种模式对照

| | `CAP_SERVER_URL` 为空 | `CAP_SERVER_URL` 有值（**正式出包用这个**） |
|---|---|---|
| 页面加载来源 | 本地 `assets/public/index.html` | 远程后端 URL |
| 需要用户填服务器地址 | 需要（`/setup` 页） | 不需要 |
| Cookie / 同源校验 | 跨源 → 401 + 403，**登录不了** | 同源 → 全部正常 |
| 后端更新 | 必须重打 APK | 打开就是最新版 |

> ⚠️ 所以 `CAP_SERVER_URL` 必须非空，否则打出来的是个用不了的离线壳。

---

## 5. 出包方式 A：GitHub Actions（推荐，现状主路径）

不需要本地装 Android Studio / JDK / SDK，网页上点一下即可。

### 5.1 一次性准备

在仓库 `Settings → Secrets and variables → Actions → Variables` 新增：

| 名称 | 值示例 | 说明 |
|---|---|---|
| `ZHISHI_SERVER_URL` | `https://你的域名` 或 `https://1.2.3.4:17777` | 后端地址，**必须是 `https://`**。用域名证书最稳妥（90 天）；用 Let's Encrypt 的 IP 证书也可（公开信任、不需要备案），但只有 160 小时有效期 |

### 5.2 触发

`Actions → Build Android APK → Run workflow`

也可以手动在输入框 `server_url` 里临时指定地址（优先于仓库变量）。

### 5.3 CI 内部 8 个步骤

| # | 步骤 | 要点 |
|---|---|---|
| 1 | 解析后端地址 | `inputs.server_url` → 回退 `vars.ZHISHI_SERVER_URL`，都没有则报错退出；去掉末尾 `/` |
| 2 | 准备环境 | Node 22 + npm cache；**JDK 21**（Capacitor 8 强制要求） |
| 3 | 补 Android SDK 许可 | 不用 `android-actions/setup-android@v3`（它按 Node 20 构建，被强制跑在 Node 24 上会失败）；改用 runner 预装 SDK，只跑 `sdkmanager --licenses` |
| 4 | 构建 + 生成工程 | `npm ci` → `CAP_SERVER_URL=... npm run build` → `npx cap add android` → `npx cap sync android`。**三步都要带 `CAP_SERVER_URL`**，否则生成的配置里没有 `server.url` |
| 5 | 生成图标与启动图 | `npx @capacitor/assets generate --android`，深青 `#1F5C5A` + 纸色 `#F3EFE6`；用 `npx --yes` 不装进依赖，避免把 sharp 拖进应用 |
| 6 | 明文 HTTP 补丁 | 带 `if: startsWith(..., 'http://')` 条件，**HTTPS 部署下自动跳过**（知拾不会执行） |
| 7 | 固定 debug 签名 | `actions/cache` 缓存 `~/.android/debug.keystore`（key `zhishi-debug-keystore-v1`），否则每次签名都变，装新版必须先卸载 |
| 8 | 编译 + 上传 | `chmod +x gradlew` → `./gradlew assembleDebug --no-daemon` → 产物上传为 artifact `zhishi-apk`，保留 30 天 |

### 5.4 取包

该次运行页面底部 **Artifacts → `zhishi-apk`**，解压得到 `app-debug.apk`，传到手机安装（需允许「安装未知来源应用」）。

---

## 6. 出包方式 B：本地手动构建

需要 **JDK 21 + Android SDK**（或 Android Studio）。

```bash
cd frontend

# 1) 构建前端并注入后端地址（必须是 https:// 且 APK 能访问到）
CAP_SERVER_URL=https://1.2.3.4:17777 npm run build

# 2) 生成 / 同步 Android 工程
npm run cap:add        # = cap add android（首次）
npm run cap:sync       # = cap sync android

# 3) 编译
cd android && ./gradlew assembleDebug
```

Windows（PowerShell）等价写法：

```powershell
cd frontend
$env:CAP_SERVER_URL = "https://1.2.3.4:17777"
npm run build
npm run cap:add
npm run cap:sync
cd android
.\gradlew.bat assembleDebug
```

产物：`frontend/android/app/build/outputs/apk/debug/app-debug.apk`

> `frontend/android/` 是 `cap add` 现场生成的，**不入库**。它的内容取决于当次构建时的
> `CAP_SERVER_URL`，所以每次都重新生成，不要手工改里面的文件。
>
> 另外：仓库里现存的 `frontend/android/` 是某次**没带** `CAP_SERVER_URL` 生成的
> （`assets/capacitor.config.json` 里没有 `server` 字段，`AndroidManifest.xml` 也没有
> `usesCleartextTraffic`）。直接拿它 `assembleDebug` 打出来的包装上会登录不了，
> 务必按上面步骤重新 `cap sync`。

---

## 7. 产物参数

| 项 | 值 | 出处 |
|---|---|---|
| 包名 / applicationId | `com.zhishi.app` | `capacitor.config.ts` |
| 应用名 | 知拾 | `res/values/strings.xml` |
| minSdk | 24（Android 7.0） | `android/variables.gradle` |
| compileSdk / targetSdk | 36 | 同上 |
| JDK | 21 | `app/capacitor.build.gradle` |
| Gradle | 8.14.3 | `gradle-wrapper.properties` |
| 构建类型 | `debug` | `assembleDebug` |
| 权限 | 仅 `INTERNET` | `AndroidManifest.xml` |
| 原生代码 | 空 `MainActivity extends BridgeActivity` | — |
| Capacitor 插件 | 无（`plugins.json` 为 `[]`） | — |

---

## 8. 风险与注意事项（发版前务必看）

| 风险 | 说明 |
|---|---|
| **证书有效期是最大的坑** | 用 Let's Encrypt 的 **IP 证书**只有 **160 小时（约 6.7 天）**，必须配好自动续期 + deploy-hook reload。一旦续期失败，App 直接报证书错误打不开。**用域名证书（90 天）会稳妥得多** |
| **纯在线，断网白屏** | 这是远程壳，不是离线 App。没有网络就是白屏 |
| **地址固化在 APK 里** | 后端换域名 / IP / 协议，必须重跑 workflow 重新出包 |
| **必须是 debug 包** | 当前只出 `assembleDebug`，未配正式签名，不适合上架应用商店 |
| **首次部署先建账号** | 公网开放前先完成管理员账号初始化，否则任何人都可能抢先创建 |

### 常见故障排查

| 现象 | 原因 | 处理 |
|---|---|---|
| 能打开但一直「未登录」/ 写操作 403 | `CAP_SERVER_URL` 为空，退化成离线壳，跨源了 | 确认 `cap add`/`cap sync` 时带了 `CAP_SERVER_URL` |
| 打开报证书错误 / 打不开 | 证书过期（IP 证书只有 160 小时） | 检查自动续期与 deploy-hook reload |
| 装新版提示「应用未安装」 | debug keystore 每次构建都不同 | 走 CI（已缓存 keystore），或先卸载旧版 |
| 请求超时 / 连不上 | 手机访问不到该地址 | 同一网络，或公网可达；检查防火墙端口 |
| 打开白屏 | 见 §10 附注（仅 http 后端会出现） | — |

---

## 9. 附件

```
apk生成技术方案/
├── README.md                              # 本文档
└── scripts/
    ├── capacitor.config.ts                # Capacitor 配置（核心）
    ├── android-apk.yml                    # GitHub Actions 出包工作流
    └── enable-android-cleartext.mjs       # 明文 HTTP 补丁脚本（HTTPS 部署用不到，仅备查）
```

图标与启动图源素材在仓库 `frontend/resources/`：`icon.png`（1024）、`splash.png`（2732）。

---

## 10. 附注：关于明文 HTTP（知拾不适用）

**知拾后端用 HTTPS，本节内容不会触发，可跳过。** 之所以保留，是因为代码里确实有这段逻辑
（`capacitor.config.ts` 的 `cleartext` 字段、workflow 里那一步、以及 `scripts/` 下的补丁脚本），
读代码时容易产生疑问。

背景：

- Android API 28+ 默认**禁止明文 HTTP 流量**
- Capacitor 只在工程里有 Cordova 插件时才自动写 `android:usesCleartextTraffic`
- 纯 Capacitor 工程若用 `http://` 地址，不加这个属性会**白屏**（`net::ERR_CLEARTEXT_NOT_PERMITTED`）
- 所以 `frontend/scripts/enable-android-cleartext.mjs` 会往 `<application>` 里补一行属性（幂等）

触发条件（三者同时满足才会执行）：

1. `CAP_SERVER_URL` 以 `http://` 开头
2. `capacitor.config.ts` 里 `cleartext` 被置为 `true`
3. CI 里 `if: startsWith(steps.cfg.outputs.server_url, 'http://')` 成立

**用 `https://` 时**：`cleartext` 自动为 `false`，不需要 `usesCleartextTraffic`，也不需要内置 CA
（公开信任的证书 WebView 直接认）。这正是知拾的部署方式，所以这条路径永远走不到。

若将来要在内网 / Tailscale 用明文，把 `CAP_SERVER_URL` 写成 `http://...`，CI 会自动打上补丁 ——
但**仅限内网**，公网必须 HTTPS。
