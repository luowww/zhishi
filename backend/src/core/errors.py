"""统一异常，前端 request() 解析 detail 字段。"""

from __future__ import annotations


class AppError(Exception):
    """业务异常基类。

    ``code`` 是给程序看的稳定标识（如 ``PLUGIN_PERMISSION_DENIED``），
    前端可以按 code 做分支，而不是匹配中文文案。
    """

    def __init__(self, message: str, *, status_code: int = 400, code: str | None = None) -> None:
        super().__init__(message)
        self.message = message
        self.status_code = status_code
        self.code = code


class NotFoundError(AppError):
    def __init__(self, message: str = "资源不存在") -> None:
        super().__init__(message, status_code=404)


class ConflictError(AppError):
    def __init__(self, message: str = "资源冲突") -> None:
        super().__init__(message, status_code=409)
