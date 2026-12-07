# 小游戏合集（game-demo）

**示例插件：安装不需要编译。**

- `main` 语言只有 Python，由宿主解释执行
- 页面资源是原生 HTML / CSS / JS，原样下发，没有构建步骤
- 安装 = 上传 zip → 审核 → 应用内下载解压；升级 = 换一个 zip

## 两个页面

| 页面 | 技术 | 说明 |
|---|---|---|
| 2048 | C6 sandbox iframe | 纯手写 HTML/CSS/JS，方向键或滑动；iframe 没有 cookie、没有宿主 API |
| 猜数字 | C2 声明式 | 表单提交 + 动态统计/列表 + 按钮，后端只有几十行 Python |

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
