"""全局配置（模块级单例）。

从 backend/config.yml 加载基础配置，并提供解析后的路径等便捷属性。
模块导入时即创建唯一的 config 实例，全程序复用。
"""

from __future__ import annotations

import os
from pathlib import Path

import yaml

from .paths import backend_dir, is_frozen, runtime_dir
from .user_context import current_user_key

# backend/ 目录（config.yml 所在位置）作为相对路径基准
_BACKEND_DIR = backend_dir()

_DEFAULTS = {
    "storage_dir": "./storage",
    "image_base_dir": "./storage/images",
    "database_url": "sqlite:///./data/zhishi.db",
    # 远程账号分支：禁用匿名本地库，未登录时不读写 data/zhishi.db
    "remote_only": False,
    "max_concurrency": 1,
    "question_gen_max_concurrency": 3,
    "question_gen_max_pages": 30,
    # MinerU：local=本机 mineru-api；cloud=mineru.net 云端 API
    "mineru_mode": "local",
    "mineru_api_token": "",
    "mineru_api_base": "https://mineru.net",
    "mineru_model_version": "vlm",
    # PDF 解析策略：smart=可疑(公式/结构缺失)走 MinerU；all=全部 PDF 走 MinerU；scanned_only=仅扫描件
    "pdf_parse_policy": "smart",
    # MinerU 独立安装目录（留空则用 ~/.zhishi/mineru）；闲时自动释放进程
    "mineru_install_dir": "",
    "mineru_idle_seconds": 600,
    # 扫描件优先走 zhixu 网关的 /v1/ocr（登录 zhixu 后就不用自己配 MinerU token）；
    # 关掉则回到本地 mineru-api / mineru.net。网关失败会自动回退本地。
    "ocr_via_gateway": True,
    # 公开资料书架：远端 catalog.json 地址（HTTPS，同源下载 + 大小/SHA-256 校验）
    "public_library_url": "https://bamborder.com/zhishi-updates/public-library/catalog.json",
}

class Config:
    """全局配置。模块级单例：import 时自动加载一次。"""

    def __init__(self) -> None:
        self._data: dict = dict(_DEFAULTS)
        self._config_path: Path | None = None
        self._load_yml()

    def config_path(self) -> Path:
        """当前读写的 config.yml 路径。"""
        if self._config_path is not None:
            return self._config_path
        env = os.environ.get("ZHISHI_CONFIG", "").strip()
        if env:
            return Path(env)
        primary = _BACKEND_DIR / "config.yml"
        if primary.is_file() or not is_frozen():
            return primary
        return runtime_dir() / "config.yml"

    def _load_yml(self) -> None:
        env = os.environ.get("ZHISHI_CONFIG", "").strip()
        candidates = []
        if env:
            candidates.append(Path(env))
        candidates.append(_BACKEND_DIR / "config.yml")
        candidates.append(runtime_dir() / "config.yml")
        path = next((p for p in candidates if p.is_file()), None)
        if path is None:
            return
        self._config_path = path
        with open(path, "r", encoding="utf-8") as f:
            loaded = yaml.safe_load(f) or {}
        for key, value in loaded.items():
            self._data[key] = value

    def reload(self) -> None:
        self._data = dict(_DEFAULTS)
        self._load_yml()

    def update_values(self, updates: dict) -> None:
        """更新内存并写回 config.yml（只改传入的键）。"""
        for key, value in updates.items():
            self._data[key] = value
        self._save_yml()

    def _save_yml(self) -> None:
        path = self.config_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        # 保留已有键顺序：先读旧文件键，再合并
        existing: dict = {}
        if path.is_file():
            with open(path, "r", encoding="utf-8") as f:
                existing = yaml.safe_load(f) or {}
        for key, value in self._data.items():
            existing[key] = value
        header = (
            "# 知拾本地配置\n"
            "# 说明：本机自用单用户，无需鉴权。相对路径均以 backend/ 为基准。\n"
            "# 也可在设置页修改 MinerU 等项；保存后立即生效。\n\n"
        )
        with open(path, "w", encoding="utf-8") as f:
            f.write(header)
            yaml.safe_dump(existing, f, allow_unicode=True, sort_keys=False, default_flow_style=False)
        self._config_path = path

    @property
    def storage_dir(self) -> Path:
        """**当前用户**的 storage 根目录。

        - 匿名（未登录 zhixu）：``config.yml`` 里的 ``storage_dir``（老布局，兼容）
        - 已登录：``<data>/users/<account_key>/storage``

        随 ``database.switch_user()`` 变化，所以全项目直接用 ``config.storage_dir``
        的地方（documents / uploads / RAG 索引 / 缓存）天然按账号隔离。
        """
        key = current_user_key()
        if key:
            return self.user_storage_dir(key)
        return self._resolve(self._data["storage_dir"])

    @property
    def device_storage_dir(self) -> Path:
        """**设备级** storage 根目录（不随账号切换）。

        放「装在设备上的东西」：插件、skill。换账号不该让已装插件消失。
        """
        return self._resolve(self._data["storage_dir"])

    @property
    def image_base_dir(self) -> Path:
        key = current_user_key()
        if key:
            return self.user_storage_dir(key) / "images"
        return self._resolve(self._data["image_base_dir"])

    @property
    def remote_only(self) -> bool:
        """只使用远程账号库：不打开、不迁移、不清理匿名 data/zhishi.db。"""
        env = os.environ.get("ZHISHI_REMOTE_ONLY", "").strip().lower()
        if env:
            return env not in {"0", "false", "no", "off"}
        return bool(self._data.get("remote_only", False))

    @property
    def database_url(self) -> str:
        url = self._data["database_url"]
        if url.startswith("sqlite:///./"):
            rel = url.replace("sqlite:///./", "")
            return f"sqlite:///{runtime_dir() / rel}"
        return url

    @property
    def database_path(self) -> Path | None:
        """默认（匿名）SQLite 库的文件路径；非 SQLite / 内存库返回 None。"""
        url = self.database_url
        prefix = "sqlite:///"
        if not url.startswith(prefix):
            return None
        raw = url[len(prefix):]
        if not raw or raw == ":memory:" or raw.startswith("file:"):
            return None
        path = Path(raw)
        return path if path.is_absolute() else path.resolve()

    @property
    def data_dir(self) -> Path:
        """多用户隔离的根目录：默认库所在目录（默认就是仓库的 ``data/``）。"""
        db_path = self.database_path
        return db_path.parent if db_path is not None else (runtime_dir() / "data")

    @property
    def users_root(self) -> Path:
        """``<data>/users``：每个 zhixu 账号一个子目录。"""
        return self.data_dir / "users"

    def user_dir(self, account_key: str) -> Path:
        """某个账号的本地环境目录 ``<data>/users/<account_key>``。"""
        return self.users_root / account_key

    def user_storage_dir(self, account_key: str) -> Path:
        """某个账号的 storage 根目录。"""
        return self.user_dir(account_key) / "storage"

    @property
    def active_user_path(self) -> Path:
        """「当前是哪个账号」的持久化标记（重启后据此切库）。"""
        return self.data_dir / "active_user.json"

    @property
    def max_concurrency(self) -> int:
        return int(self._data.get("max_concurrency", 1))

    @property
    def question_gen_max_concurrency(self) -> int:
        raw = self._data.get("question_gen_max_concurrency")
        if raw is None:
            return max(1, self.max_concurrency)
        return max(1, int(raw))

    @property
    def question_gen_max_pages(self) -> int:
        return max(1, int(self._data.get("question_gen_max_pages", 30)))

    @property
    def public_library_url(self) -> str:
        """公开资料目录地址：环境变量 > config.yml > 生产默认。"""
        raw = (
            os.environ.get("ZHISHI_PUBLIC_LIBRARY_URL")
            or self._data.get("public_library_url")
            or "https://bamborder.com/zhishi-updates/public-library/catalog.json"
        )
        return str(raw).strip()

    @property
    def mineru_mode(self) -> str:
        raw = (os.environ.get("MINERU_MODE") or self._data.get("mineru_mode") or "local")
        mode = str(raw).strip().lower()
        return mode if mode in {"local", "cloud"} else "local"

    @property
    def mineru_api_token(self) -> str:
        env = (os.environ.get("MINERU_API_TOKEN") or "").strip()
        if env:
            return env
        return str(self._data.get("mineru_api_token") or "").strip()

    @property
    def mineru_api_base(self) -> str:
        raw = (
            os.environ.get("MINERU_API_BASE")
            or self._data.get("mineru_api_base")
            or "https://mineru.net"
        )
        return str(raw).strip().rstrip("/") or "https://mineru.net"

    @property
    def mineru_model_version(self) -> str:
        raw = (
            os.environ.get("MINERU_MODEL_VERSION")
            or self._data.get("mineru_model_version")
            or "vlm"
        )
        ver = str(raw).strip().lower()
        return ver if ver in {"pipeline", "vlm"} else "vlm"

    @property
    def pdf_parse_policy(self) -> str:
        raw = (
            os.environ.get("PDF_PARSE_POLICY")
            or self._data.get("pdf_parse_policy")
            or "smart"
        )
        policy = str(raw).strip().lower()
        return policy if policy in {"smart", "all", "scanned_only"} else "smart"

    @property
    def mineru_install_dir(self) -> Path:
        """MinerU 独立环境目录（默认 ~/.zhishi/mineru）。"""
        raw = (os.environ.get("MINERU_INSTALL_DIR") or self._data.get("mineru_install_dir") or "").strip()
        base = Path(raw).expanduser() if raw else Path.home() / ".zhishi" / "mineru"
        return base

    @property
    def mineru_idle_seconds(self) -> int:
        raw = os.environ.get("MINERU_IDLE_SECONDS") or self._data.get("mineru_idle_seconds") or 600
        try:
            return max(0, int(raw))
        except (TypeError, ValueError):
            return 600

    @property
    def ocr_via_gateway(self) -> bool:
        """扫描件是否优先走 zhixu 网关的 ``/v1/ocr``（默认 **True**）。

        默认开着的理由：登录 zhixu 后用户已经拿到了网关凭据，不用再自己装
        MinerU / 申请 mineru.net token。关掉就回到本地 mineru-api（或 mineru.net）。
        网关失败会自动回退本地，所以这个开关只决定「先试谁」。
        """
        raw = os.environ.get("OCR_VIA_GATEWAY")
        if raw is None:
            raw = self._data.get("ocr_via_gateway", True)
        if isinstance(raw, bool):
            return raw
        if isinstance(raw, (int, float)):
            return bool(raw)
        return str(raw).strip().lower() in {"1", "true", "yes", "on"}

    @property
    def gateway_model(self) -> str:
        """zhixu 网关用的模型名（网关注册表里的 ``model_id``，默认 ``deepseek-flash``）。

        网关只认注册表里的 id，改这个值就能换模型，不用改代码：
        ``ZHIXU_GATEWAY_MODEL`` 环境变量 或 ``config.yml`` 的 ``gateway_model``。
        """
        raw = (
            os.environ.get("ZHIXU_GATEWAY_MODEL")
            or self._data.get("gateway_model")
            or "deepseek-flash"
        )
        return str(raw).strip() or "deepseek-flash"

    @property
    def gateway_model_source(self) -> str:
        """当前 ``gateway_model`` 的来源：``env`` / ``config`` / ``default``。

        设置页只改 ``config.yml`` 的 ``gateway_model``；若部署侧显式设置了
        ``ZHIXU_GATEWAY_MODEL`` 环境变量，则以环境变量为准（设置页只读提示）。
        """
        if str(os.environ.get("ZHIXU_GATEWAY_MODEL") or "").strip():
            return "env"
        if str(self._data.get("gateway_model") or "").strip():
            return "config"
        return "default"

    @property
    def zhixu_base_url(self) -> str:
        """zhixu 服务器地址（config.yml 的 ``zhixu.base_url``，默认 http://127.0.0.1:8765）。"""
        raw = self._data.get("zhixu") or {}
        if isinstance(raw, dict):
            value = str(raw.get("base_url") or "").strip()
            if value:
                return value.rstrip("/")
        return "http://127.0.0.1:8765"

    @property
    def zhixu_gateway_base_url(self) -> str:
        """LLM/OCR 网关地址覆盖（config.yml 的 ``zhixu.gateway_base_url`` 或 env）。

        用途：zhixu 下发的 ``llm_base_url`` 是**对外地址**（公网域名/IP），但本机
        通过反代/隧道访问时要用另一个地址（典型：``127.0.0.1:8769`` 隧道）。
        配了就以它为准（需写到 ``/v1`` 这一层，例如 ``http://127.0.0.1:8769/v1``）。
        """
        import os

        env = os.environ.get("ZHIXU_GATEWAY_BASE_URL", "").strip()
        if env:
            return env.rstrip("/")
        raw = self._data.get("zhixu") or {}
        if isinstance(raw, dict):
            value = str(raw.get("gateway_base_url") or "").strip()
            if value:
                return value.rstrip("/")
        return ""

    @property
    def zhixu_timeout(self) -> float:
        """调 zhixu 的超时秒数（config.yml 的 ``zhixu.timeout_seconds``，默认 15）。"""
        raw = self._data.get("zhixu") or {}
        if isinstance(raw, dict):
            try:
                value = float(raw.get("timeout_seconds") or 15)
            except (TypeError, ValueError):
                return 15.0
            return value if value > 0 else 15.0
        return 15.0

    @property
    def plugins(self) -> dict:
        """插件配置（config.yml 的 ``plugins`` 段）。

        形如：
            plugins:
              builtin:
                english: true
              external:
                hello: false
              allow_unsigned: false
              mcp_servers:
                - id: files
                  type: stdio
                  command: npx
                  args: ["-y", "@modelcontextprotocol/server-filesystem", "D:/notes"]
                  enabled: false
        """
        raw = self._data.get("plugins")
        return raw if isinstance(raw, dict) else {}

    @property
    def plugins_dir(self) -> Path:
        """外部插件安装目录：``<device_storage_dir>/plugins``（每个插件一个子目录）。

        **设备级**，不随 zhixu 账号切换：插件是「装在这台机器上的软件」，
        换账号后还得能用。
        """
        return self.device_storage_dir / "plugins"

    @property
    def plugins_allow_unsigned(self) -> bool:
        """是否允许加载「没签名、也没 sha256 校验记录」的外部插件（默认 False）。

        外部插件是进程内 Python 代码，等于完全信任（能读整个数据库），
        所以默认只加载官方包 / 校验过的包 / 通过安装接口显式装的包。
        手写 ``false`` 也要能正确识别，所以这里做字符串兜底。
        """
        raw = self.plugins.get("allow_unsigned", False)
        if isinstance(raw, bool):
            return raw
        if isinstance(raw, (int, float)):
            return bool(raw)
        return str(raw).strip().lower() in {"1", "true", "yes", "on"}

    @property
    def plugins_agent_tools(self) -> bool:
        """除对话 Agent 之外，是否也给其它 Agent 注入插件工具（默认 **False**）。

        涉及：出题 / 讲题 / 每日任务 / 目录编排 / 陪读 / 专项训练教练。
        默认关着是有原因的：这些 Agent 对提示词极其敏感（「不提交」「降级成规则版」
        这类问题刚修过），多塞几个工具就会干扰它的决策；而且它们的提示词里
        **没有**插件段落（``plugin_tools``），模型手上有工具却不知道该用。

        打开后行为：插件工具跟在原有工具后面（``plugins/agent_tools.py``），
        工具名不冲突（``<plugin_id>_<fn>`` / ``mcp_<server>_<tool>``），
        模型不用也不会影响原有流程。想用得顺，还得给对应提示词加插件段落。

        ``config.yml``::

            plugins:
              agent_tools: true
        """
        raw = self.plugins.get("agent_tools", False)
        if isinstance(raw, bool):
            return raw
        if isinstance(raw, (int, float)):
            return bool(raw)
        return str(raw).strip().lower() in {"1", "true", "yes", "on"}

    def mineru_settings_public(self) -> dict:
        """给前端的配置视图（含 token，本机单用户）。"""
        return {
            "mode": self.mineru_mode,
            "api_token": self.mineru_api_token,
            "api_base": self.mineru_api_base,
            "model_version": self.mineru_model_version,
            "pdf_parse_policy": self.pdf_parse_policy,
            "ocr_via_gateway": self.ocr_via_gateway,
            "config_path": str(self.config_path()),
        }

    def _resolve(self, value: str) -> Path:
        p = Path(value)
        if not p.is_absolute():
            # 开发：相对 backend/；冻结 exe：相对 exe 目录
            base = runtime_dir() if is_frozen() else backend_dir()
            p = base / p
        return p.resolve()

    def ensure_dirs(self) -> None:
        """建好运行需要的目录（设备级 + 当前用户的 storage）。"""
        self.device_storage_dir.mkdir(parents=True, exist_ok=True)
        self._resolve(self._data["image_base_dir"]).mkdir(parents=True, exist_ok=True)
        self.storage_dir.mkdir(parents=True, exist_ok=True)
        self.image_base_dir.mkdir(parents=True, exist_ok=True)
        self.data_dir.mkdir(parents=True, exist_ok=True)


config = Config()

