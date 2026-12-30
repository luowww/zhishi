"""公开资料书架：远端目录代理与下载入库接口的请求/响应模型。"""

from __future__ import annotations

from typing import Optional

from pydantic import BaseModel, Field


class PublicLicense(BaseModel):
    id: str
    name: str
    url: Optional[str] = None
    commercial_use: bool = True
    share_alike: bool = False
    attribution: str = ""
    modifications: Optional[str] = None
    source_url: Optional[str] = None
    notes: Optional[str] = None


class PublicInstalled(BaseModel):
    document_id: str
    version: str = ""
    status: str = "processing"


class PublicCatalogItem(BaseModel):
    id: str
    group: str
    title: str
    subtitle: Optional[str] = None
    summary: str = ""
    category: str = ""
    version: str
    file_name: str
    path: str
    file_type: str
    size: int
    sha256: str
    pages: Optional[int] = None
    license: PublicLicense
    installed: Optional[PublicInstalled] = None
    update_available: bool = False


class PublicCatalogGroup(BaseModel):
    id: str
    name: str
    description: str = ""


class PublicCatalogResponse(BaseModel):
    schema_version: int = 1
    catalog_version: str
    generated_at: str = ""
    groups: list[PublicCatalogGroup] = Field(default_factory=list)
    items: list[PublicCatalogItem] = Field(default_factory=list)
    source: str = "remote"
    fetched_at: str = ""


class PublicInstallRequest(BaseModel):
    item_id: str
    force: bool = False


class PublicInstallStartResponse(BaseModel):
    status: str
    job_id: Optional[str] = None
    document_id: Optional[str] = None
    message: str = ""
