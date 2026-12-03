# zhishi 客户端接 zhixu 契约 v1

> 三个 agent 并行开发时必须遵守。
> - **Agent A（client-sync）**：本地后端同步引擎（`services/sync.py` + `models/sync.py` + `api/sync.py`）
> - **Agent B（client-auth）**：本地后端认证代理（`api/auth.py` 改造 + `core/zhixu_client.py`）
> - **Agent C（client-ui）**：前端登录/注册页（`features/auth/`）

---

## 0. 架构

```
React 前端（平板/笔记本）
   │ 调本地后端（127.0.0.1:7777，现有）
   ▼
zhishi 本地后端（FastAPI + SQLite）
   │ 转发到 zhixu
   ▼
zhixu 服务器（PostgreSQL）
```

**为什么走本地后端代理**：APK 里的 WebView 跨域 + 服务器地址要可配置，代理层统一处理。

---

## 1. 服务器地址配置

本地后端新增配置项（`config.yml`）：

```yaml
zhixu:
  base_url: "http://127.0.0.1:8765"   # 默认；用户可在设置页改
  timeout_seconds: 15
```

读取方式：`config.zhixu_base_url`（Agent B 实现）。

---

## 2. Agent B：认证代理

### 2.1 新增 `core/zhixu_client.py`

```python
class ZhixuClient:
    """调 zhixu 服务器的 HTTP 客户端（httpx）。"""

    def __init__(self, base_url: str, timeout: float = 15.0): ...

    async def login(self, username: str, password: str) -> dict:
        """POST {base}/api/v1/auth/token (form: username, password)
        返回 {"access_token": str, "token_type": "bearer"}"""

    async def register(self, email: str, password: str, verification_code: str) -> dict:
        """POST {base}/api/v1/auth/register
        返回用户信息"""

    async def send_verification(self, email: str) -> dict:
        """POST {base}/api/v1/auth/send-verification"""

    async def me(self, token: str) -> dict:
        """GET {base}/api/v1/auth/users/me"""

    async def request(self, method: str, path: str, *, token: str | None = None, **kw) -> dict:
        """通用请求（Agent A 的 sync 代理会用到）"""
```

**错误处理**：zhixu 返回 4xx/5xx 时抛 `ZhixuError(status, detail)`，由 API 层翻译成 zhishi 的错误格式（`{"detail": ..., "code": ...}`）。

### 2.2 改 `api/auth.py`

**新增**（保留现有的本地 setup/login/logout）：

```python
@router.post("/zhixu/login")
def zhixu_login(body: ZhixuLoginIn, db: Session = Depends(get_db)):
    """用 zhixu 账号登录。成功后把 token 存进本地（加密/明文均可，见下），
    并返回本地会话（这样前端不用改现有 AuthContext 太多）。"""

@router.post("/zhixu/register")
def zhixu_register(body: ZhixuRegisterIn):
    """注册 zhixu 账号。"""

@router.post("/zhixu/send-code")
def zhixu_send_code(body: ZhixuSendCodeIn):
    """发邮箱验证码。"""

@router.get("/zhixu/status")
def zhixu_status(db: Session = Depends(get_db)):
    """返回 {"configured": bool, "base_url": str, "logged_in": bool, "email": str|None}"""
```

**Schema**（`schemas/auth.py` 新增）：

```python
class ZhixuLoginIn(BaseModel):
    username: str          # zhixu 用 email 当 username
    password: str

class ZhixuRegisterIn(BaseModel):
    email: str
    password: str
    verification_code: str

class ZhixuSendCodeIn(BaseModel):
    email: str
```

### 2.3 token 存哪

**新增表**（`models/auth.py` 加）：

```python
class ZhixuAccount(Base):
    __tablename__ = "zhixu_accounts"
    id = Column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    user_id = Column(Integer, nullable=False, default=1, index=True)   # 本地用户（现在都是 1）
    email = Column(String(255), nullable=False)
    access_token = Column(Text, nullable=False)      # zhixu 的 JWT
    base_url = Column(String(255), nullable=False)   # 登录时用的服务器地址
    created_at = Column(DateTime, default=datetime.utcnow)
    updated_at = Column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)
```

**说明**：明文存（本地 SQLite，APK 沙箱内）。如果要加密，用 `cryptography`（已依赖），但 v1 先明文 + 注释说明。

> **多用户隔离（B 方案）之后**：`user_id` 仍然恒为 1，但「1」的含义变成
> 「**当前这个本地库里唯一的那个人**」——每个 zhixu 账号一个独立本地库
> （`data/users/<email_sha256[:16]>/zhishi.db`），所以凭据也只属于那个库。
> 登录/退出 zhixu 会把整个进程切到对应库，详见 `docs/多用户隔离.md`。
> 这一层不影响同步逻辑：`sync.py` 仍然只跟「当前库」打交道。

---

## 3. Agent A：同步引擎

### 3.1 新增 `models/sync.py`

```python
class SyncState(Base):
    __tablename__ = "sync_state"
    table_name = Column(String(64), primary_key=True)
    last_pull_at = Column(DateTime, nullable=True)    # 上次 pull 的 server_time
    last_push_at = Column(DateTime, nullable=True)

class SyncOutbox(Base):
    __tablename__ = "sync_outbox"
    id = Column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    table_name = Column(String(64), nullable=False, index=True)
    record_id = Column(String(64), nullable=False)
    op = Column(String(16), nullable=False)          # upsert / delete
    payload = Column(Text, nullable=True)            # JSON
    created_at = Column(DateTime, default=datetime.utcnow)
    attempts = Column(Integer, default=0)
    last_error = Column(Text, nullable=True)
    __table_args__ = (Index("ix_sync_outbox_pending", "table_name", "created_at"),)
```

### 3.2 新增 `services/sync.py`

```python
class SyncService:
    # ---- 入队（业务代码改数据后调）----
    def enqueue(self, db, table_name: str, record_id: str, op: str, payload: dict | None = None) -> None:
        """写一条 outbox 记录（幂等：同 table+record 只保留最新一条）"""

    # ---- 推送 ----
    async def push(self, db, *, limit: int = 100) -> dict:
        """取 outbox 未发送的行，按表分组调 zhixu /sync/push，
        成功后删除 outbox 行；失败 attempts += 1，指数退避（3s/9s/27s/81s，上限 5 分钟）
        返回 {"pushed": n, "failed": n, "conflicts": [...]}"""

    # ---- 拉取 ----
    async def pull(self, db, *, tables: list[str] | None = None, limit: int = 500) -> dict:
        """从 sync_state.last_pull_at 开始拉，写回本地表（按 table_name 分发到
        user_notes / chapter_study_plans 等），更新 last_pull_at
        返回 {"pulled": n, "tables": {...}}"""

    # ---- 全量 ----
    async def sync_all(self, db) -> dict:
        """push + pull 一轮"""
```

### 3.3 新增 `api/sync.py`

```python
@router.post("/push")       # 手动触发（前端/调试用）
@router.post("/pull")
@router.post("/run")        # push + pull
@router.get("/status")      # 返回 {"pending": n, "last_pull_at": ..., "last_push_at": ...}
```

### 3.4 写回本地表（pull 时）

**按 `table_name` 分发**（只做 3 张表，其余先跳过）：

| table_name | 写回哪 |
|---|---|
| `user_notes` | `user_notes`（按 id upsert） |
| `chapter_study_plan_progress` | `chapter_study_plan_progress` |
| `quiz_answers` | `quiz_answers` |

**其余表**（`chat_messages` 等）先**只记日志跳过**，代码里 `# TODO(写回)` 标注。

### 3.5 触发时机

| 事件 | 动作 |
|---|---|
| 登录 zhixu 成功后 | `pull()` 全量 |
| 本地数据变更 | `enqueue()` → 防抖 3 秒 → `push()` |
| 每 5 分钟 | `push()` |
| 前端手动点"同步" | `run()` |

**防抖实现**：`services/sync.py` 里起一个 `threading.Timer`（3 秒），重复调用只保留最后一个。

---

## 4. Agent C：前端

### 4.1 改 `features/auth/LoginPage.tsx`

**加一个"登录方式"切换**：

```
┌─────────────────────────────────┐
│  [本地账号]  [云端账号]          │  ← Tab
├─────────────────────────────────┤
│  云端账号（zhixu）               │
│  邮箱  [________________]        │
│  密码  [________________]        │
│                                  │
│  [登录]                          │
│                                  │
│  还没有账号？[注册]              │
│                                  │
│  服务器：[http://...]（可改）    │
└─────────────────────────────────┘
```

### 4.2 新建 `features/auth/RegisterPage.tsx`

```
邮箱      [________________]
验证码    [______]  [发送验证码]
密码      [________________]
确认密码  [________________]

[注册]
已有账号？[登录]
```

**验证码流程**：
1. 点"发送验证码" → `POST /api/v1/auth/zhixu/send-code`
2. 60 秒倒计时（防重复点）
3. 注册成功 → 自动登录（调 `/zhixu/login`）

### 4.3 改 `lib/api.ts`

```typescript
export const authApi = {
  // ... 现有
  zhixuStatus() { return request("GET", "/api/v1/auth/zhixu/status") },
  zhixuLogin(data: { username: string; password: string }) {
    return request("POST", "/api/v1/auth/zhixu/login", data)
  },
  zhixuRegister(data: { email: string; password: string; verification_code: string }) {
    return request("POST", "/api/v1/auth/zhixu/register", data)
  },
  zhixuSendCode(data: { email: string }) {
    return request("POST", "/api/v1/auth/zhixu/send-code", data)
  },
  zhixuSync() { return request("POST", "/api/v1/sync/run") },
  zhixuSyncStatus() { return request("GET", "/api/v1/sync/status") },
}
```

### 4.4 设置页加"同步"卡片

显示：
- 当前登录的 zhixu 账号（email）
- 上次同步时间
- 待同步条数
- [立即同步] 按钮

---

## 5. 边界

**不做**：
- 不做双向冲突合并（后写胜出）
- 不做实时推送
- 不传原始 PDF
- 不改现有本地登录（保留单机模式）

**必须保留**：
- 未登录 zhixu 也能用本地功能（离线优先）
