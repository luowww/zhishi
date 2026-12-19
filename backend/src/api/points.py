"""积分中心代理（钱包 / 签到 / 任务奖励 / 充值商城 / 活跃心跳）。

客户端不直接访问云端 zhixu：所有请求由本地后端带当前账号的云端 token 转发。
本地只做透传，**余额、可领额度、价格、订单状态一律以云端返回为准**，
前端不做任何自算。

约定：
- 上游 4xx 原样返回状态码与错误码（前端按 ``code`` 分支，例如 ``REWARD_EXPIRED``、
  ``CHECKIN_DISABLED``、``MALL_DISABLED``），不吞成 502；
- 上游 401 视为云端登录失效：标记账号 revoked 并返回 401（前端会引导重新登录）；
- 上游不可达 / 返回非 JSON 才归 502，避免把网络问题和业务拒绝混在一起。
"""

from __future__ import annotations

from typing import Any, Optional
from urllib.parse import quote

import httpx
from fastapi import APIRouter, Body, Depends, Query
from sqlalchemy.orm import Session

from ..core.config import config
from ..core.database import get_db
from ..core.errors import AppError

router = APIRouter(prefix="/api/v1", tags=["points"])

_TIMEOUT = 30.0


def _access_token(db: Session) -> str | None:
    try:
        from ..services.sync import _access_token

        return _access_token(db)
    except Exception:  # noqa: BLE001 - 取不到凭据按未登录处理
        return None


def _mark_revoked(db: Session, reason: str) -> None:
    try:
        from ..services.zhixu_auth import mark_revoked

        mark_revoked(db, reason=reason)
    except Exception:  # noqa: BLE001 - 标记失败不影响错误返回
        pass


def _upstream_error(resp: httpx.Response) -> tuple[str, str | None]:
    """把 FastAPI 的 ``{"detail": str | {"code","message"}}`` 翻成 (message, code)。"""
    code: str | None = None
    message = ""
    try:
        payload = resp.json()
    except ValueError:
        payload = None
    if isinstance(payload, dict):
        detail = payload.get("detail")
        if isinstance(detail, dict):
            raw_code = detail.get("code")
            code = raw_code if isinstance(raw_code, str) and raw_code else None
            raw_message = detail.get("message") or detail.get("detail")
            if isinstance(raw_message, str) and raw_message:
                message = raw_message
        elif isinstance(detail, str):
            message = detail
    if not message:
        message = (resp.text or "").strip()[:300] or f"云端返回 HTTP {resp.status_code}"
    return message, code


def _cloud(
    db: Session,
    method: str,
    path: str,
    *,
    params: dict[str, Any] | None = None,
    body: Any = None,
    timeout: float = _TIMEOUT,
) -> Any:
    """带当前账号云端 token 请求 zhixu（同步 httpx，与 cloud_read 同款用法）。"""
    token = _access_token(db)
    base = (config.zhixu_base_url or "").rstrip("/")
    if not token or not base:
        raise AppError("请先登录云端账号", status_code=401, code="CLOUD_NOT_LOGGED_IN")
    clean_params = {k: v for k, v in (params or {}).items() if v is not None}
    try:
        with httpx.Client(timeout=timeout, follow_redirects=True) as client:
            resp = client.request(
                method,
                base + path,
                params=clean_params or None,
                json=body,
                headers={"Authorization": f"Bearer {token}"},
            )
    except httpx.HTTPError as exc:
        raise AppError("云端服务暂时不可用，请稍后再试", status_code=502, code="POINTS_UPSTREAM_UNAVAILABLE") from exc

    if resp.status_code >= 400:
        message, code = _upstream_error(resp)
        if resp.status_code == 401:
            _mark_revoked(db, f"points {path} HTTP 401")
            raise AppError("云端登录已失效，请重新登录", status_code=401, code="CLOUD_UNAUTHORIZED")
        raise AppError(message, status_code=resp.status_code, code=code)

    if resp.status_code == 204 or not resp.content:
        return None
    try:
        return resp.json()
    except ValueError as exc:
        raise AppError("云端返回格式异常", status_code=502, code="POINTS_UPSTREAM_BAD_RESPONSE") from exc


# ── 钱包 ──────────────────────────────────────────────────────────


@router.get("/points/me")
def points_me(db: Session = Depends(get_db)):
    """积分账户（账面 / 冻结 / 可用）。"""
    return _cloud(db, "GET", "/api/v1/points/me")


@router.get("/points/ledger")
def points_ledger(
    cursor: Optional[int] = Query(None),
    limit: Optional[int] = Query(None, ge=1, le=50),
    change_type: Optional[str] = Query(None),
    db: Session = Depends(get_db),
):
    """收支流水（云端游标分页）。"""
    return _cloud(
        db,
        "GET",
        "/api/v1/points/ledger",
        params={"cursor": cursor, "limit": limit, "change_type": change_type},
    )


@router.get("/points/sources")
def points_sources(db: Session = Depends(get_db)):
    """积分来源汇总（只读，服务端聚合）。"""
    return _cloud(db, "GET", "/api/v1/points/sources")


# ── 每日签到 ──────────────────────────────────────────────────────


@router.get("/points/checkin")
def checkin_status(db: Session = Depends(get_db)):
    """今日签到状态（只读，不发放）。"""
    return _cloud(db, "GET", "/api/v1/points/checkin")


@router.post("/points/checkin")
def checkin_claim(db: Session = Depends(get_db)):
    """领取今日签到积分（云端幂等，粒度=用户+业务日）。"""
    return _cloud(db, "POST", "/api/v1/points/checkin")


# ── 做任务领积分 ──────────────────────────────────────────────────


@router.get("/points/rewards")
def rewards_list(
    invite_cursor: Optional[str] = Query(None),
    db: Session = Depends(get_db),
):
    """任务奖励列表 + 邀请记录（invite_cursor 翻页）。"""
    return _cloud(
        db,
        "GET",
        "/api/v1/points/rewards",
        params={"invite_cursor": invite_cursor},
    )


@router.post("/points/rewards/claim-all")
def rewards_claim_all(db: Session = Depends(get_db)):
    """一键领取全部可领奖励（云端逐项幂等）。"""
    return _cloud(db, "POST", "/api/v1/points/rewards/claim-all")


@router.post("/points/rewards/invite-link")
def rewards_invite_link(db: Session = Depends(get_db)):
    """生成 / 取回个人邀请链接。"""
    return _cloud(db, "POST", "/api/v1/points/rewards/invite-link")


@router.get("/points/rewards/{reward_id}")
def reward_detail(reward_id: str, db: Session = Depends(get_db)):
    """单个奖励状态 / 领取回执（对账与重试前核对）。"""
    return _cloud(db, "GET", f"/api/v1/points/rewards/{quote(reward_id, safe='')}")


@router.post("/points/rewards/{reward_id}/claim")
def reward_claim(reward_id: str, db: Session = Depends(get_db)):
    """领取单个奖励（云端幂等，replayed 表示重放）。"""
    return _cloud(db, "POST", f"/api/v1/points/rewards/{quote(reward_id, safe='')}/claim")


# ── 充值 / 商城 ───────────────────────────────────────────────────


@router.get("/points/mall/capabilities")
def mall_capabilities(db: Session = Depends(get_db)):
    """当前账号能不能买 / 能不能付。"""
    return _cloud(db, "GET", "/api/v1/points/mall/capabilities")


@router.get("/points/mall/products")
def mall_products(db: Session = Depends(get_db)):
    """在售商品列表。"""
    return _cloud(db, "GET", "/api/v1/points/mall/products")


@router.post("/points/mall/quote")
def mall_quote(body: dict = Body(...), db: Session = Depends(get_db)):
    """自定义金额报价（服务端签发 quote_token，客户端不得自算到账积分）。"""
    return _cloud(db, "POST", "/api/v1/points/mall/quote", body=body)


@router.post("/points/mall/orders")
def mall_create_order(body: dict = Body(...), db: Session = Depends(get_db)):
    """创建充值订单（幂等键由客户端生成）。"""
    return _cloud(db, "POST", "/api/v1/points/mall/orders", body=body)


@router.get("/points/mall/orders")
def mall_orders(
    offset: int = Query(0, ge=0),
    limit: int = Query(10, ge=1, le=50),
    db: Session = Depends(get_db),
):
    """本人订单历史。"""
    return _cloud(db, "GET", "/api/v1/points/mall/orders", params={"offset": offset, "limit": limit})


@router.get("/points/mall/orders/{order_no}")
def mall_order(order_no: str, db: Session = Depends(get_db)):
    """查询单个订单（仅本人）。"""
    return _cloud(db, "GET", f"/api/v1/points/mall/orders/{quote(order_no, safe='')}")


@router.post("/points/mall/orders/{order_no}/cancel")
def mall_cancel_order(order_no: str, db: Session = Depends(get_db)):
    """取消未支付订单（仅 CREATED）。"""
    return _cloud(db, "POST", f"/api/v1/points/mall/orders/{quote(order_no, safe='')}/cancel")


@router.post("/points/realpay/orders/{order_no}/pay")
def realpay_pay(
    order_no: str,
    body: Optional[dict] = Body(default=None),
    db: Session = Depends(get_db),
):
    """创建真实支付意图（返回支付宝收银台 pay_url）。"""
    return _cloud(
        db,
        "POST",
        f"/api/v1/points/realpay/orders/{quote(order_no, safe='')}/pay",
        body=body or {},
    )


@router.post("/points/realpay/orders/{order_no}/cancel")
def realpay_cancel(order_no: str, db: Session = Depends(get_db)):
    """取消订单（先关渠道单）。"""
    return _cloud(db, "POST", f"/api/v1/points/realpay/orders/{quote(order_no, safe='')}/cancel", body={})


@router.post("/points/realpay/orders/{order_no}/compensate")
def realpay_compensate(order_no: str, db: Session = Depends(get_db)):
    """对账补偿：向渠道查证并把本地订单状态收敛到最终态。"""
    return _cloud(db, "POST", f"/api/v1/points/realpay/orders/{quote(order_no, safe='')}/compensate", body={})


# ── 活跃心跳（active_15m / 30m / 60m 任务依赖） ────────────────────


@router.post("/activity/heartbeat")
def activity_heartbeat(body: dict = Body(...), db: Session = Depends(get_db)):
    """上报前台活跃心跳：body = {session_id, visible, interacted}。"""
    return _cloud(db, "POST", "/api/v1/activity/heartbeat", body=body)
