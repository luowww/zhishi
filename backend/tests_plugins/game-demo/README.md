# 小游戏合集（game-demo）

**示例插件：安装不需要编译。**

- `main` 语言只有 Python，由宿主解释执行
- 页面资源是原生 HTML / CSS / JS，原样下发，没有构建步骤
- 安装 = 上传 zip → 审核 → 应用内下载解压；升级 = 换一个 zip

## 两个页面

| 页面 | 技术 | 说明 |
|---|---|---|
| 2048 | C6 sandbox iframe + C6 SDK v2 | 纯手写 HTML/CSS/JS；加载宿主下发的 `c6/sdk.js`，用 `zhishi.call("/score")` 读写最高分、破纪录时 `zhishi.toast` |
| 猜数字 | C2 声明式 | 表单提交 + 动态统计/列表 + 按钮，后端只有几十行 Python |

## 2048 的 C6 SDK 用法（v2）

`ui/index.html` 先加载宿主下发的 SDK（绝对路径，不带静态 token 路径段）：

```html
<script src="/api/v1/plugins-ui/c6/sdk.js"></script>
<script src="./app.js"></script>
```

`ui/app.js` 里：

```js
// 打开时读最高分（api.data 的 score namespace）
zhishi.call("/score").then(function (data) {
  if (data.ok) bestEl.textContent = String(data.best);
});

// 分数变化 / 结束时保存（合并 2.5s 内的变化，控制在 30 次/分钟 RPC 限流以下）
zhishi.call("/score", { method: "POST", body: { score: score } }).then(function (data) {
  if (data.new_record) zhishi.toast("新纪录：" + data.best + " 分");
});
```

后端 `register(api)` 里注册两个同名不同方法的接口：

```python
api.route("/score", get_score)                        # GET 读最高分
api.route("/score", post_score, methods=("POST",))    # POST 写最高分
```

未登录时 `api.data` 抛 401，`_guard` 把它转成 `{ok:false,error:"插件数据需要先登录"}`，
C6 页面显示 0 分并继续可玩（不 500、不白屏）。

协议与安全边界见 `docs/plugins/plugin-c6-sdk.md`。

## 本地试装

```powershell
# 打包（就是 zip，没有编译）
python -c "import zipfile,pathlib; ..."
# 或用仓库脚本
python scripts/build_official_plugin.py --source backend/tests_plugins/game-demo
```

然后：插件 → 安装插件（上传 zip），或在市场里安装。

> 注意：C6 页面只对 **verified/official** 插件开放。本地 zip 安装是 explicit，
> 页面的 C6 部分会被降级；走市场安装（sha256 校验）才是 verified。
