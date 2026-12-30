# 云端网关模型 Key 配置指南（zhixu-backend）

> 适用版本：Issue #24 方案 —— 客户端只切换请求里的 `model` 名称，**不保存任何模型供应商 Key**；
> 供应商 Key、Base URL、路由与计价全部配置在云端 `zhixu-backend` 的部署环境中。
> 本文所有示例都使用占位符，**不要把真实 Key 写进仓库、Issue、PR、截图或客户端配置**。

## 1. 模型与网关对照表

客户端选择模型时只认网关 `LLM_MODEL_REGISTRY` 里的 `model_id`（必须满足
`^[a-z0-9][a-z0-9._-]{0,63}$`，全小写）。供应商真实模型名放在 `model_name`，只留在服务端。

| 推荐序 | 供应商 | 展示名称 | 网关 `model_id`（请求里的 `model`） | 供应商真实 `model_name` | OpenAI 兼容 Base URL | 申请 / 管理入口 |
|---|---|---|---|---|---|---|
| 1（默认） | DeepSeek 官方 | DeepSeek-Flash | `deepseek-flash` | `deepseek-v4-flash`（以控制台为准） | `https://api.deepseek.com/v1` | 平台：https://platform.deepseek.com/ ｜API Key：https://platform.deepseek.com/api_keys ｜文档：https://api-docs.deepseek.com/zh-cn/quick_start/pricing |
| 2 | 智谱 BigModel | GLM-5.3-Flash | `glm-5.3-flash` | `glm-5.3-flash` | `https://open.bigmodel.cn/api/paas/v4` | 控制台：https://bigmodel.cn/ ｜API Key：https://open.bigmodel.cn/usercenter/apikeys ｜文档：https://docs.bigmodel.cn/cn/guide/start/pricing |
| 3 | 阿里云百炼 | Qwen3.8-Flash | `qwen3.8-flash` | `qwen3.8-flash` | 标准：`https://dashscope.aliyuncs.com/compatible-mode/v1`；百炼工作空间 MaaS 专属：`https://ws-<workspace-id>.<region>.maas.aliyuncs.com/compatible-mode/v1` | 控制台：https://bailian.console.aliyun.com/ ｜API Key 文档：https://help.aliyun.com/zh/model-studio/get-api-key ｜计费：https://help.aliyun.com/zh/document_detail/3183275.html |
| 4 | MiniMax 开放平台 | MiniMax-M3.1-Flash | `minimax-m3.1-flash`（小写） | `MiniMax-M3.1-Flash` | `https://api.minimaxi.com/v1`（备用 `https://api.minimax.cn/v1`） | 平台：https://platform.minimaxi.com/ ｜API Key：https://platform.minimaxi.com/user-center/basic-information/interface-key ｜OpenAI 兼容文档：https://platform.minimax.cn/docs/api-reference/text-openai-api |

注意事项：
- **MiniMax**：控制台创建的 Key 形如 `sk-api-...`，供应商模型名有大小写（`MiniMax-M3.1-Flash`）；网关 `model_id` 必须写成全小写 `minimax-m3.1-flash`。
- **Qwen**：普通百炼 Key（`sk-...`）配标准地址；百炼工作空间 MaaS Key（`sk-ws-...`）必须配控制台给出的专属地址（`https://ws-<workspace-id>.<region>.maas.aliyuncs.com/compatible-mode/v1`），两者不要混用。
- 若控制台菜单路径有调整，以各平台控制台内「API Key / 接口密钥」页面为准。

## 2. 在云端服务器配置 Key（环境变量）

`zhixu-backend` 读取凭据的顺序：**进程环境变量优先（显式空值也算覆盖）→ 服务器上的 `tina.env`**。
`LLM_MODEL_REGISTRY` 里只写**环境变量名**（`credential_env`），绝不能写 Key 本身。

在运行 `zhixu` 主进程的服务器环境中配置（PM2 `ecosystem.config.cjs` 的 `env`、systemd
`EnvironmentFile`，或服务器本机 `tina.env`，权限建议 `chmod 600`）：

```dotenv
# 每个变量可放 1 个 Key；支持逗号分隔多个 Key 轮询（会建多个实例）
LLM_API_KEY=replace-with-deepseek-key
LLM_API_KEY_ZHIPU=replace-with-zhipu-key
LLM_API_KEY_QWEN=replace-with-qwen-key
LLM_API_KEY_MINIMAX=replace-with-minimax-key
LLM_DEFAULT_MODEL=deepseek-flash
```

> 变量名可自行约定，但必须与下面注册表里每条记录的 `credential_env` 完全一致。

## 3. 配置模型注册表 `LLM_MODEL_REGISTRY`

在同一个进程环境中加入单行 JSON（下面是参考价格，单位为「元 / 1K tokens」，
上线前务必按采购价核对；`input_price_per_1k` / `output_price_per_1k` 缺失或为 0 会触发 409 `model_price_unavailable`）：

```bash
LLM_MODEL_REGISTRY='[
  {"model_id":"deepseek-flash","provider":"deepseek","model_name":"deepseek-v4-flash","display_name":"DeepSeek-Flash","base_url":"https://api.deepseek.com/v1","credential_env":"LLM_API_KEY","enabled":true,"input_price_per_1k":0.001,"output_price_per_1k":0.004,"cache_hit_price_per_1k":0.00002,"context_window":1000000,"capabilities":["tools","vision"],"profile_mode":"chat","default_max_output_tokens":65536},
  {"model_id":"glm-5.3-flash","provider":"zhipu","model_name":"glm-5.3-flash","display_name":"GLM-5.3-Flash","base_url":"https://open.bigmodel.cn/api/paas/v4","credential_env":"LLM_API_KEY_ZHIPU","enabled":true,"input_price_per_1k":0.0008,"output_price_per_1k":0.0028,"cache_hit_price_per_1k":0.00023,"context_window":1000000,"capabilities":["tools","vision"],"profile_mode":"chat","default_max_output_tokens":131072},
  {"model_id":"qwen3.8-flash","provider":"qwen","model_name":"qwen3.8-flash","display_name":"Qwen3.8-Flash","base_url":"https://dashscope.aliyuncs.com/compatible-mode/v1","credential_env":"LLM_API_KEY_QWEN","enabled":true,"input_price_per_1k":0.00096,"output_price_per_1k":0.00324,"cache_hit_price_per_1k":0.00011,"context_window":1000000,"capabilities":["tools","vision"],"profile_mode":"chat","default_max_output_tokens":131072},
  {"model_id":"minimax-m3.1-flash","provider":"minimax","model_name":"MiniMax-M3.1-Flash","display_name":"MiniMax-M3.1-Flash","base_url":"https://api.minimaxi.com/v1","credential_env":"LLM_API_KEY_MINIMAX","enabled":true,"input_price_per_1k":0.001,"output_price_per_1k":0.004,"cache_hit_price_per_1k":0.0001,"context_window":1000000,"capabilities":["tools","vision"],"profile_mode":"chat","default_max_output_tokens":524288}
]'
```

字段说明：
- `model_id`：网关与客户端使用的稳定值（全小写）；`model_name`：供应商侧真实模型名。
- `base_url`：填到 `/v1`（或 `/api/paas/v4`、`/compatible-mode/v1`）这一层，**不要**带 `/chat/completions`，服务端会自行拼接。
- `credential_env`：凭据的**环境变量名**，不是 Key；多个 Key 用英文逗号分隔。
- `input_price_per_1k` / `output_price_per_1k` / `cache_hit_price_per_1k`：元 / 1K tokens；按模型实际价格填写。
- `default_max_output_tokens`：非 DeepSeek 模型**必填**，否则未显式传 `max_tokens` 的请求会返回 409 `model_output_budget_unavailable`。
- `profile_mode`：`chat` / `quiz_gen` / `onboarding`；常规对话/出题可先统一填 `chat`，再按 #381 需要细化。
- 若 Qwen 使用百炼工作空间 MaaS 的 `sk-ws-...` Key，把 `qwen3.8-flash` 的 `base_url` 换成控制台专属地址 `https://ws-<workspace-id>.<region>.maas.aliyuncs.com/compatible-mode/v1`。

## 4. 生效与验证

1. 重新加载/重启 `zhixu` 主进程（注册表在启动时构建；更新配置后重启最稳妥）。
2. 免鉴权模型清单应返回 4 条且默认 `deepseek-flash`：
   ```bash
   curl -sS https://<zhixu-host>/api/v1/models
   ```
   预期：`items` 包含 `deepseek-flash / glm-5.3-flash / qwen3.8-flash / minimax-m3.1-flash`，`default_model_id` 为 `deepseek-flash`，响应头带 `X-Model-Registry-Version`。
3. 已登录用户可看权限过滤后的清单（需登录态）：`GET /api/v1/me/models`。
4. 客户端验证：登录竹渐账号 → 设置 → 高级与开发者选项 → 云端 LLM 网关 → 切换模型并保存；发起对话/出题后确认 `model` 字段变化、积分流水按模型单价扣减。客户端不会也不需要填写任何供应商 Key。
5. 重启客户端后设置页应回显已保存模型；切回 DeepSeek-Flash 即恢复默认模型。

## 5. 常见错误排查

| 现象 / 错误码 | 原因 | 处理 |
|---|---|---|
| `/api/v1/models` 的 `items` 为空 | 未配置 `LLM_MODEL_REGISTRY`，或所有条目 `credential_env` 对应的变量为空 | 按第 2、3 节配置并重启 |
| 400 `MODEL_NOT_AVAILABLE`（客户端显示「当前模型不可用」） | 请求的 `model_id` 不在注册表或已停用 | 核对客户端目录与注册表 `model_id` 完全一致（全小写） |
| 403 `MODEL_FORBIDDEN` | `users.model_access` 白名单不包含该模型 | 调整用户 `model_access`（空 / `*` 为全部可用） |
| 409 `model_price_unavailable` | 注册表单价缺失、为 0 或非法 | 补齐 `input_price_per_1k` / `output_price_per_1k` |
| 409 `model_output_budget_unavailable` | 非 DeepSeek 模型未填 `default_max_output_tokens` | 按供应商最大输出补齐 |
| 上游 401 | 供应商 Key 填错、过期或与 Base URL 区域不匹配（如 Qwen 工作空间 Key 配了标准地址） | 重新到控制台生成/核对 Key 与地址 |
| 客户端提示「当前模型由环境变量 ZHIXU_GATEWAY_MODEL 指定，设置页无法覆盖」 | 部署侧显式设置了 `ZHIXU_GATEWAY_MODEL` | 去掉该环境变量后重启，或在部署侧修改 |

## 6. 安全要求

- 真实 Key 只进入服务器环境变量 / `tina.env`（`chmod 600`），不要写入 `LLM_MODEL_REGISTRY`、代码、客户端 `tina.env`、Issue、PR 或聊天截图。
- Key 一旦泄露，立即到对应平台控制台重置，并更新云端环境变量后重启。
- 客户端接口只回显脱敏后的网关短效 Key（`sk-zhixu****abcd`），供应商 Key 从不下发客户端。
