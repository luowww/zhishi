"""插件市场服务器的配置。

生产：PostgreSQL（``PLUGIN_SERVER_DATABASE_URL=postgresql://...``）。
单测：SQLite（临时文件），保证零外部依赖。
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path


@dataclass
class Settings:
    data_dir: Path
    database_url: str
    admin_token: str
    dev_token: str
    hmac_secret: str
    download_ttl: int = 600
    max_zip_bytes: int = 20 * 1024 * 1024
    max_zip_entries: int = 5000

    @property
    def blob_dir(self) -> Path:
        return self.data_dir / "blobs"


def load_settings(data_dir: str | os.PathLike[str] | None = None) -> Settings:
    root = Path(data_dir or os.getenv("PLUGIN_SERVER_DATA") or "./data").resolve()
    root.mkdir(parents=True, exist_ok=True)
    database_url = os.getenv("PLUGIN_SERVER_DATABASE_URL") or str(root / "market.db")
    return Settings(
        data_dir=root,
        database_url=database_url,
        admin_token=os.getenv("PLUGIN_SERVER_ADMIN_TOKEN", "dev-admin-token"),
        dev_token=os.getenv("PLUGIN_SERVER_DEV_TOKEN", "dev-user-token"),
        hmac_secret=os.getenv("PLUGIN_SERVER_HMAC_SECRET", "dev-hmac-secret"),
    )
