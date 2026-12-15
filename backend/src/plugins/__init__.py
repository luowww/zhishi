"""插件系统。

一个收口，三个来源（详见 :mod:`src.plugins.external` 与 ``docs/plugins/plugin-development.md``）：

1. **外部插件**（``storage/plugins/<id>/``，含 ``plugin.json`` + 代码）：**主推形态**。
   官方插件（bundled）、用户本地装的（local）、以后从插件服务器下的（remote）都走这条路。
2. **内置插件**（``plugins/builtin/<id>/``）：随主程序编译进来的老形态，保留给英语插件，
   等它迁出去之后这里只留空壳。
3. **MCP server**（``config.yml`` 的 ``plugins.mcp_servers``）：逃生口，默认空。

``PLUGIN_API_VERSION`` 是清单里 ``api_version`` 要比对的主版本号。
"""

from .external import PLUGIN_API_VERSION
from .registry import plugin_registry

__all__ = ["plugin_registry", "PLUGIN_API_VERSION"]
