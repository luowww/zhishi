# Android PDF 内嵌图片提取（PDFBox）

知拾的「文本型 PDF 图片」原来只在桌面端能用：`backend/src/services/parser.py`
的 `extract_pdf_images()` 走 PyMuPDF（`page.get_images()` + `extract_image()`），
而 PyMuPDF 是 C 扩展，Android 上装不了（`build.gradle` 里那行
`// install "pymupdf"  // 预期失败`）。之前的代码在 Android 上直接 `return {}`。

试过的替代方案都不行：

| 方案 | 结果 |
| --- | --- |
| PyMuPDF | 装不上（C 扩展，Chaquopy 无 wheel） |
| pdfminer.six | 装得上（纯 Python），但**提不到图**：480 页的书 PyMuPDF 拿 168 张，pdfminer 检测出 0 张 |
| **PDFBox（Android 移植版）** | ✅ 本次方案。纯 Java，无 `java.awt` 依赖，`PDImageXObject.getImage()` 直接返回 `android.graphics.Bitmap` |

```
backend/src/services/kb.py            ← _persist_pdf_images()（一行没动）
        ↓  parser.extract_pdf_images(content)  →  {3: [{data, ext, width, height, y}]}
backend/src/services/parser.py        ← extract_pdf_images() 的 Android 分支
        ↓  jclass("com.zhishi.probe.PdfImageExtractor")
android-probe/.../PdfImageExtractor.kt ← PDFBox：PDDocument.load → PDImageXObject.getImage()
        ↓
com.tom-roush:pdfbox-android:2.0.27.0  ← PDFBox 2.0.x 的 Android 移植（awt → android.graphics）
```

---

## 1. 文件清单

新增：

| 文件 | 作用 |
| --- | --- |
| `android-probe/app/src/main/java/com/zhishi/probe/PdfImageExtractor.kt` | 单例。`extractImagesJson(pdfPath, outDir, minSize)` 提图存 JPEG、返回 JSON；`ensureInitialized(context)` 初始化 PDFBox 资源加载器 |
| `android-probe/README-pdfbox.md` | 本文 |

改动：

| 文件 | 改动 |
| --- | --- |
| `android-probe/app/build.gradle` | `dependencies` 里加 `implementation "com.tom-roush:pdfbox-android:2.0.27.0"` |
| `backend/src/services/parser.py` | `extract_pdf_images()` 的 Android 分支改成调 `_extract_pdf_images_android()`；新增该函数 + `_pdf_image_extractor_cls()` / `_android_context()`；顶部加 `logger` |
| `android-probe/.../MainActivity.kt` | **只加了一段注释掉的 TODO**（PDFBox 资源加载器），现有逻辑一行没动 |

**没动**：`kb.py` 的 `_persist_pdf_images()`、`ChromaStore` / `FtsVectorStore` /
`OnnxVectorStore`、`MainActivity` 的任何可执行代码。

## 2. 依赖版本

| 依赖 | 版本 | 说明 |
| --- | --- | --- |
| `com.tom-roush:pdfbox-android` | `2.0.27.0` | Apache PDFBox 2.0.x 的 Android 移植。包名是 `com.tom_roush.pdfbox.*`（注意下划线），API 与桌面版 PDFBox 2.0.x 基本一致，差别只有一处：`PDImageXObject.getImage()` 返回 `android.graphics.Bitmap` 而不是 `java.awt.image.BufferedImage` |

为什么用它：

- **纯 Java，无 native 库**：不涉及 ABI / 16KB page size 那些坑（对比 `onnxruntime-android`）。
- **体积小**：AAR 约 5MB（`com.tom_roush.pdfbox.*` + 精简版 commons-logging），打出来的 APK 增量可以忽略。
- **`getImage()` 直接给 Bitmap**：省掉自己写 JPEG/PNG/CCITT/JBIG2 解码，也省掉在 Python 侧拼 Pillow。
- 备选 `pdfbox-android` 的其它版本没有更好：2.0.27.0 是 2.0 线上较新的一个，
  3.x（`com.tom-roush:pdfbox-android:3.0.x`）API 大改（`Loader.loadPDF()`），没必要跟。

> minSdk 24 / compileSdk 35 都在 pdfbox-android 的支持范围内，不需要额外配置。
> **如果以后打开 R8（`minifyEnabled true`）**，要加 keep 规则，否则 Chaquopy 的
> `jclass()` 会找不到类（和 `OnnxEmbedder` 一样）：
> ```
> -keep class com.zhishi.probe.PdfImageExtractor { *; }
> ```

## 3. 数据结构契约（**必须和桌面完全一致**）

`kb.py` 的 `_persist_pdf_images()` 直接消费 `extract_pdf_images()` 的返回值，
两个分支的字段名/类型不能有任何偏差：

```python
{
    3: [   # 页码，1 基
        {
            "data": b"\xff\xd8...",   # bytes，图片本体
            "ext": "jpg",             # 扩展名（不带点），决定图床文件名
            "width": 258,             # int，原图像素宽
            "height": 258,            # int
            "y": 0.0,                 # float，页面上的 y 坐标（本版恒 0.0）
        },
    ],
}
```

Kotlin → Python 的中间格式是 **JSON 字符串**（图片本体走文件）：

```json
[{"page": 3, "file": "p3_1.jpg", "w": 258, "h": 258, "y": 0.0}]
```

为什么用 JSON 而不是 `Array<Any>`：Chaquopy 跨语言传 Bitmap / Java 集合很别扭
（要 `jarray` + 逐字段读），而「元数据走 JSON 字符串 + 图片走文件」两边都是原生类型，
出错时 Python 侧 `json.loads` 一失败就自然降级。

## 4. 与桌面（PyMuPDF）的两点差别

1. **`ext` 恒为 `jpg`**：Kotlin 侧统一 `Bitmap.compress(JPEG, 85)`。
   桌面版能拿到 PDF 里的原始编码字节（PNG/JPEG/JBIG2 原样返回），Android 侧
   PDFBox 解出来就是 Bitmap，没有「原始字节」可取。对课本插图（几何图/函数图像）
   质量 85 的 JPEG 足够，体积也更小。
2. **`y` 恒为 `0.0`**：要拿图片在页面上的 y 坐标，得用 `PDFStreamEngine` 子类
   解析内容流、把 `cm`/`Do` 变换矩阵累乘到图片位置，工作量大且容易在畸形 PDF 上
   出问题。而 `_persist_pdf_images()` 本来就是**把图片按顺序插到该页正文末尾**
   （它自己也说了「拿不到这张图在第几行」），所以只要求「同页内顺序稳定」——
   PDFBox 按资源字典顺序遍历 `xObjectNames`，同一份 PDF 每次结果一致。
   真要补，入口在 `PdfImageExtractor.extractImagesJson()` 里 `put("y", 0.0)` 那一行。

另外两点行为差异（可接受，但值得知道）：

- **同一张图被多页复用**（比如每页页眉的校徽）：每页都会各存一份（文件名按页区分）。
  桌面版 `page.get_images()` 也是按页枚举的，行为一致，只是会多占一点图床空间。
- **`/SMask`（透明蒙版）**：PDFBox 只把「XObject 是图像」的对象当图，
  `/SMask` 不会单独成图（桌面版 PyMuPDF 的 `get_images` 默认也不单独给）。
  JPEG 没有 alpha 通道，本来也存不了透明度。

## 5. 怎么验证

### 5.1 构建 + 安装

```bash
cd android-probe
./gradlew assembleDebug            # Windows: gradlew.bat assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

> 本机（worktree）**没有 JDK / Android SDK，没有跑过编译**，Kotlin 代码是人工核对的
> （import、API 签名、括号）。第一次 `assembleDebug` 可能要修一两个小问题，见第 8 节。

### 5.2 看 logcat（最主要的手段）

```bash
adb logcat -c
adb logcat -s PdfImageExtractor python zhishi-android
```

上传一本**文本型 PDF**（有图、不是扫描件）后，预期看到：

```
I PdfImageExtractor: PDFBoxResourceLoader 初始化完成
I PdfImageExtractor: 开始提图：input.pdf（58234 KB，480 页，minSize=32）
I PdfImageExtractor: 进度 20/480 页，已存 55 张，跳过 31 张
I PdfImageExtractor: 进度 40/480 页，已存 112 张，跳过 60 张
I PdfImageExtractor: 进度 60/480 页，已存 168 张，跳过 92 张
...
I PdfImageExtractor: 提图完成：480 页，存 168 张，跳过 1523 张，耗时 41000ms
```

Python 侧：`_extract_pdf_images_android()` 里有一条汇总日志
（`logger.info("Android PDF 提图（PDFBox）：%s 页 / %s 张 ...")`，logger 名
`src.services.parser`）。**注意 Android 上这条 INFO 大概率看不到**：
`main.py` 的 `_setup_file_logging()` 把文件 handler 挂在 `backend/logs/`（APK 内
只读路径）上，`OSError` 被吞掉，于是 `src` logger 既没有 handler 也不落盘，
INFO 直接被丢弃；只有 **WARNING 及以上**会经 Chaquopy 的 stderr 打到 logcat
（tag `python`）：

```
W python: Android PDF 提图失败，跳过图片：IOException: ...
```

所以**张数以 Kotlin 那条 `提图完成` 为准**，或者直接数图床文件（见 5.3）。

关注点：

- `开始提图：` 里的**页数**要和 PDF 实际页数一致（不一致说明 PDFBox 把页面树读错了）。
- `存 N 张`：**测试用的那本书（`test_docs/26版张宇1000题刷题本（数一）基础强化合并版(1).pdf`，
  480 页）前 60 页，PyMuPDF 拿到 168 张**。Android 侧数字应该**接近**（见第 7 节，
  jpg/png 都会收，所以理论上完全一致；如果有出入，先看有没有 `处理失败` 的 W 日志）。
- `跳过 M 张` 会很大（1000+）：这本 PDF 里大量小于 32px 的碎图（公式符号、装饰线），
  `min_size` 过滤掉是预期行为，不是 bug。
- `耗时`：480 页整本大约 **30~90 秒**（中端平板），比 PyMuPDF 慢 2~3 倍——
  因为要把每张图解成 Bitmap 再压 JPEG。**只影响上传后的后台解析**，不影响 UI。

### 5.3 看落盘结果（图床 + 数据库）

图片落在 `storage_dir/documents/<doc_id>/images/`（Android 上是
`/data/data/com.zhishi.probe/files/zhishi/storage/documents/<doc_id>/images/`）：

```bash
# 图片张数（期望 168 左右）
adb shell run-as com.zhishi.probe sh -c 'ls files/zhishi/storage/documents/*/images | wc -l'
# 前几张的文件名：image_<书名slug>-003-1-xxxxx.jpg（页号-页内序号-uuid 后缀）
adb shell run-as com.zhishi.probe sh -c 'ls files/zhishi/storage/documents/*/images | head'
```

数据库里应该有对应登记（`page_num` / `image_index` / `file_name`）：

```bash
adb shell run-as com.zhishi.probe \
  sqlite3 files/zhishi/zhishi.db \
  "select page_num, image_index, file_name from document_images order by page_num limit 10;"
```

（设备上没 `sqlite3` 的话，`adb pull` 出来用桌面工具看。）

### 5.4 端到端：前端能看到图

1. 上传那本 PDF，等解析完成；
2. 打开文档，翻到有图的那一页 —— 页尾应该出现若干张图片（`![](images/xxx.jpg)` 渲染出来的）；
3. 或者直接看 md：`pages/page_003.md` 的末尾应该有 `![](images/...)`：

```bash
adb shell run-as com.zhishi.probe sh -c 'grep -c "images/" files/zhishi/storage/documents/*/parsed.md'
```

### 5.5 降级路径（故意搞坏）

```bash
# ① 传一个损坏的 PDF（随便改几个字节）→ 应该只有一条 E 日志，文本解析照常
# ② 把 Kotlin 类名改错（或 R8 裁掉）→ Python 侧 warning，返回 {}，不影响解析
```

预期：**任何情况下都不崩**。`PdfImageExtractor` 出错一律返回 `"[]"`，
Python 侧 `_extract_pdf_images_android()` 出错一律返回 `{}`。

## 6. 内存注意

| 项 | 量级 | 说明 |
| --- | --- | --- |
| `PDDocument.load()` 480 页 | 30~80 MB | PDFBox 懒解析（只读 xref + 对象表），但 480 页的书 xref 本身就大 |
| 单张 Bitmap | `w × h × 4` B | ARGB_8888。1000×1000 = **4 MB**，2500×2500 = **25 MB**，扫描件整页 3508×2480 ≈ **35 MB** |
| JPEG 编码缓冲 | 几十 KB ~ 几 MB | `Bitmap.compress` 内部流式写，`FileOutputStream` 直接落盘，不攒在内存里 |
| **峰值** | 基线 + **最大那一张图** ≈ 基线 + 35 MB | 关键在「一次只持有一张」 |

代码里为此做了三件事：

1. **先比尺寸再解码**：`xobj.width/height < minSize` 直接 `continue`，
   `getImage()` 都不会调用 —— 这本 480 页的书有 1500+ 张碎图，全部跳过，省掉大量解码；
2. **存完立刻 `bitmap.recycle()`**（在 `finally` 里，异常路径也回收）：
   Bitmap 的像素内存在 Java 堆之外，等 GC 太慢，大 PDF 很容易 OOM；
3. **单张图单独 try/catch `Throwable`**：某张图解码抛 `OutOfMemoryError` 时
   只丢这一张（记一条 W 日志 + `skipped++`），整篇解析继续。
   —— 所以「提图数量比桌面少几张」时，先搜 logcat 里的 `处理失败`。

补充：

- `PDDocument` 用 `.use {}` 包住，异常路径也会 `close()`（否则 480 页的解析缓存会一直挂着，
  直到 GC）；
- 临时 PDF + JPEG 在 `_extract_pdf_images_android()` 的 `finally` 里 `shutil.rmtree()` 掉，
  不会堆在磁盘上（一本书的图可能几十 MB）；
- 提图整体在 `synchronized(lock)` 里串行执行（PDFBox 有进程级静态状态），
  多本书同时解析时不会互相踩，但会排队 —— 上传解析本来就是后台低频任务。
- 极端情况下（一页里全是超大扫描图）仍可能 OOM。真要压，可以把
  `xobj.image` 换成 `xobj.getImage(rect, subsampling)` 做降采样（`subsampling=2` 边长减半、
  内存 1/4），但那样 `width/height` 就和原图对不上了，得另想办法记录。

## 7. 预期结果（测试基准）

测试文件：`test_docs/26版张宇1000题刷题本（数一）基础强化合并版(1).pdf`（480 页，约 57 MB）

| 指标 | 桌面（PyMuPDF） | Android（PDFBox）期望 |
| --- | --- | --- |
| 前 60 页图片数 | **168** | **168**（± 少量：见下方说明） |
| 格式 | png / jpg 混合（原始编码） | 全 jpg（质量 85） |
| `y` 坐标 | 真实页面坐标 | 全 0.0 |
| 耗时 | 1~2 秒 | 30~90 秒 |
| 内存峰值 | 很低（不解码） | 基线 + 最大单图（几十 MB） |

> 数字对不上时，先确认两件事：① logcat 里 `存 N 张 / 跳过 M 张` 是**这一本**的；
> ② `跳过` 里包含所有 < 32px 的碎图，属于正常。真正要盯的是 `处理失败` 的 W 日志。

## 8. 故障排查

| 现象（logcat / 异常） | 原因 | 处理 |
| --- | --- | --- |
| `NoClassDefFoundError: com/tom_roush/pdfbox/...` | 依赖没进 APK / R8 裁掉了 | 确认 `build.gradle` 的 `implementation`；开 minify 时加 keep 规则（见第 2 节） |
| `ClassNotFoundException: com.zhishi.probe.PdfImageExtractor` | Kotlin 类被 R8 重命名/裁掉 | 同上，`-keep class com.zhishi.probe.PdfImageExtractor { *; }` |
| `提图失败，返回空结果：IOException: ...` | PDF 损坏 / 加密（需要密码） | 预期行为：返回 `"[]"`，文本照常解析；加密 PDF 若确实要支持，可给 `PDDocument.load(file, password)` 加参数 |
| `进度` 卡在某页很久 | 该页有超大图（整页扫描）在解码 | 正常，单页最多几十秒；频繁出现就考虑降采样（第 6 节末尾） |
| `处理失败：OutOfMemoryError` | 单张图太大 | 只丢那一张（数量会少 1~2 张）；`min_size` 治不了这个（那是小图过滤），要压就得上降采样方案（第 6 节末尾） |
| Python 侧 `ModuleNotFoundError: No module named 'java'` | 不是 Chaquopy 环境（桌面误走 Android 分支） | 检查 `ZHISHI_ANDROID` 环境变量；桌面不该走这个分支 |
| `Android PDF 提图失败，跳过图片：...` 但 logcat 里没有 `开始提图` | `jclass()` 失败（类不在 APK 里）或临时目录不可写 | 看完整堆栈；确认 `runtime_dir()/tmp` 可写（Android 上是 `files/zhishi/tmp`） |
| 图都存了，但正文里没有 `![](images/...)` | 不是提图的问题（`_persist_pdf_images()` 那一段） | 检查 `pages` 是否为空：`if pages:` 分支才走插引用逻辑 |

## 9. 待真机验证的清单

本 worktree 里**没有 JDK / Android SDK**，所以以下都需要在真机（或 CI）上确认：

1. **能不能编过**：最可能的两处是
   ① `PDFBoxResourceLoader.init(Context)` 的包路径（`com.tom_roush.pdfbox.android`）；
   ② `PDResources.getXObjectNames()` 的返回类型（2.0.x 是 `Iterable<COSName>`）。
   代码里**没有**用 `PDFBoxResourceLoader.isReady()`（各移植版签名不稳），
   自己维护了一个 `resourceLoaderReady` 标记。
2. **168 张这个数**：Android 侧和桌面是否一致（差异 > 5% 就要查 `处理失败` 日志）。
3. **耗时 / 内存**：480 页整本的实际耗时和峰值（`adb shell dumpsys meminfo com.zhishi.probe`
   在解析前后各看一次 `TOTAL PSS`）。
4. **图片质量**：JPEG 85 对函数图像/几何图是否够清晰（不够就调 `JPEG_QUALITY`）。
5. **`ensureInitialized` 是否真的需要**：现在 Python 侧 best-effort 调一次，
   如果 logcat 里出现 `PDFBoxResourceLoader.init 失败` 且提图正常，可以干脆删掉这个调用。
6. **加密 PDF**：目前直接失败返回 `[]`，确认这是可接受的降级。
7. **CI**：`.github/workflows/` 里的 APK 构建没有改，新依赖是纯 Java AAR，
   预期不需要额外步骤；但第一次跑 CI 要确认能拉到 `com.tom-roush:pdfbox-android`。
