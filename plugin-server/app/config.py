"""插件市场服务器的配置。

刻意保持"一个进程 + 一个 SQLite + 一个数据目录"：插件包是内容寻址的 zip，
量级很小，不需要 PG/对象存储/队列。以后要换 S3 只需替换 storage.BlobStore。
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
    def db_path(self) -> Path:
        return Path(self.database_url)

    @property
    def blob_dir(self) -> Path:
        return self.data_dir / "blobs"


def load_settings(data_dir: str | os.PathLike[str] | None = None) -> Settings:
    root = Path(data_dir or os.getenv("PLUGIN_SERVER_DATA") or "./data").resolve()
    root.mkdir(parents=True, exist_ok=True)
    return Settings(
        data_dir=root,
        database_url=str(root / "market.db"),
        admin_token=os.getenv("PLUGIN_SERVER_ADMIN_TOKEN", "dev-admin-token"),
        dev_token=os.getenv("PLUGIN_SERVER_DEV_TOKEN", "dev-user-token"),
        hmac_secret=os.getenv("PLUGIN_SERVER_HMAC_SECRET", "dev-hmac-secret"),
    )
