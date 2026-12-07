"""官方插件源目录：随主程序发布、首次启动**预装**到 ``storage/plugins/<id>/``。

为什么单独一个目录，而不是继续放 ``src/plugins/builtin/``
--------------------------------------------------------
内置插件（``src/plugins/builtin/``）是进程内 Python 包，卸载不了、也不能从市场
升级；官方插件要「预装常驻 + 用户可勾选启停 + 市场可升级」，就必须走**外部插件**
这条统一链路（安装目录 + 安装台账 + 信任判定）。所以官方包源放这里：

::

    backend/official_plugins/<plugin_id>/
        plugin.json          # 与市场包同一个清单格式（id/version/entry/...）
        __init__.py          # entry 指向的入口模块（提供 PLUGIN + register(api)）
        ...                  # 插件自己的 py 代码
        ui/                  # 可选：C6 前端包（build_official_plugin.py 一起打进 zip）

``plugins/registry.py`` 在加载外部插件前调用 ``external.preinstall_official_plugins()``：
目标目录不存在才复制（幂等），并写服务端官方台账；复制失败只 warning、不阻断启动。
市场发布用 ``scripts/build_official_plugin.py`` 把这里打成 zip。

**导入约定（重要）**：这里的目录会被动态加载成 ``zhishi_plugin_<id>`` 模块，不是
``src.*`` 包的一部分。插件代码里：

- 相对导入（``from . import store``）✅：模块名会带上 ``zhishi_plugin_`` 前缀；
- 访问主程序能力走 ``api.*`` ✅；
- 需要主程序类型/异常时写 ``from src.core.errors import AppError`` ✅
  （后端以 ``src`` 为顶层包运行，动态模块里这样写能正确解析）；
- **不要** ``from src.plugins.builtin...`` / ``from ....core...`` ❌：前者是内置插件
  的旧路径（迁移过来后不存在），后者会越出动态模块的顶层包。

这个 ``__init__.py`` 只用来让测试/打包脚本能把 ``official_plugins`` 当包导入
（``from official_plugins.english_wordbook import store``）；它不注册任何插件。
"""
