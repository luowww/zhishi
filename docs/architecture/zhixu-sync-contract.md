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
> 登录/退出 zhixu 会把整个进程切到对应库，详见 `docs/architecture/多用户隔离.md`。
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

## 3.6 一致性与边界（v1.1 补充）

> 这一节是**行为规范**，不是实现建议。真机联调时踩到的三类问题（孤儿数据滞留、
> 服务端静默丢数据、游标跑到未来导致同步静默死亡）都由此处定义来兜住。

**前提**：这个分支上没有本地账号，数据共享必须登录 zhixu。所以
**云端是唯一真相源**，本地库 = 「云端的一份副本 + 待上传队列」。

### 3.6.1 push 回执（record-level）

`POST /sync/push` **必须回执到记录级**，客户端据此决定删哪些 outbox：

```json
{
  "accepted": 3,
  "skipped": 1,
  "written":    {"user_notes": ["id1", "id2"], "documents": ["id3"]},
  "skipped_ids":{"user_notes": ["id4"]},
  "server_time": "2026-12-04T12:00:00Z",
  "conflicts": [{"table": "user_notes", "id": "id4", "reason": "stale_client_ts"}]
}
```

- `written`：**确实落库**的记录 id（新增或覆盖）。
- `skipped_ids`：被拒的记录 id（当前只有 `client_ts` 不比服务端新这一种）。
  服务端已有更新版本 → 本地这条已过时，客户端**可以**删 outbox，等下次 pull 收敛。
- 客户端规则：**只有出现在 `written` 或 `skipped_ids` 里的 outbox 行才删**；
  两者都没有的 = 服务端没处理 → 保留 outbox，`attempts+1` 退避重试。
- **向后兼容**：响应里没有 `written` 字段（老服务端）→ 退化为「`accepted >= 本次行数`
  才全删，否则全部重试」，并记一条 warning。

### 3.6.2 孤儿数据必须能补推

本地有、云端没有的记录**不能删**（离线优先，删了就是用户数据丢失），
但也不能永远躺着。两条出口：

1. `POST /api/v1/sync/repush`：忽略 `last_push_at`，把**全部本地行**重新入队
   （幂等 upsert，服务端按 `client_ts` 后写胜出，不会产生重复行）。
2. 启动时**一次性**自动补推（`sync_state` 里留 `__repush_once__` 哨兵，做完置位），
   让升级上来的客户端自动把历史孤儿补上，不用用户点。

`enqueue_all(only_never_pushed=True)` 的表级水位线（`last_push_at` 非空就整表跳过）
**只用于「日常补推」**，不能作为「这些行一定在云端」的依据。

### 3.6.3 游标（pull 的 `since`）

- 游标 = 服务端返回的 `server_time` − 容错窗口，且**不能超过本机 `now()`**
  （服务端时区配错 / 客户端时钟跑快时，游标跑到未来会让 `server_ts > since`
  永远查不到东西 → 同步静默死亡，且没有任何报错）。
- **任一所请求的表本地为空 → 本次整体全量拉**（`since=None`）。否则「本地空表 +
  游标已推进」会让这张表永远拉不到历史数据（实测：笔记本 `global_questions`
  空了但游标已过，题目永远进不来）。重复拉是安全的：所有 handler 按 id upsert。

### 3.6.4 冲突与单调字段

- 同 id 按 `client_ts` **后写胜出**（服务端已实现）。
- **单调字段不能被回退**：`user_profiles.onboarding_status` 的
  `completed` 不得被另一台设备的 `pending/in_progress` 覆盖
  （否则用户会在已完成引导的设备上又看一遍引导页）。pull 写回时取「更靠后的状态」。

### 3.6.5 删除

云端 `deleted_at` 非空（墓碑）→ 本地删。本地删了但没推成功 → 云端还在 →
下次 pull 会「复活」；所以删除也必须走 outbox（`op=delete`），不能只删本地。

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
- 首次登录后本地会话持久化；离线时仍可用本地功能（离线优先）
