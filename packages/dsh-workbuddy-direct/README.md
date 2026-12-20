# dsh-workbuddy-direct

把 **WorkBuddy（国内版 / 腾讯 copilot.tencent.com）** 与 **WorkBuddy AI（国际版 / www.workbuddy.ai）** 的账号接入 **DSHGO（手机 App 里的 DSH 引擎，DSH 0.2.x）** 的插件包。

- **主入口就是 DSHGO 插件**：原生面板里登录国内版 / 国际版账号（浏览器授权或 API Key），一键把两个站点的模型写入 profile，并常驻一条状态条显示登录与网关状态。
- 插件在引擎里启动本地 OpenAI 兼容反代网关（`127.0.0.1:7876/v1`），把请求直接转发到 WorkBuddy 官方 API；模型、推理档位、工具调用、流式输出都可用。
- 同时保留标准 DSH 0.3 的适配器入口 `dsh-workbuddy-direct/adapter`（若你在桌面 DSH 里使用）。
- 自动处理 WorkBuddy 的令牌刷新（单次使用 refresh token，跨进程加锁）、渠道校验（11128）、对话结尾校验（11153）、401 重试、内容过滤（`content_filter`）等协议细节。
- 命令行工具 `dsh-workbuddy` 也可单独使用：`login`、`status`、`models`、`logout`、`serve`。

> 本项目是社区第三方插件，与腾讯 / WorkBuddy 官方无关。请使用你自己合法拥有的账号凭据，并遵守 WorkBuddy 的服务条款。

---

## 环境要求

| 组件 | 版本 |
| --- | --- |
| Node.js | `>= 22.19.0`（需要内置 `fetch`、`AbortSignal.any`） |
| DSHGO 引擎 | DSH `>= 0.2.1-rc.2 < 0.3.0-0`；主入口 `lib/dshgo.js` 不依赖 DSH 0.3 的 `dsh-llm` 服务 |
| 标准 DSH（可选） | `>= 0.3.0-rc.1 < 0.4.0`，使用 `dsh-workbuddy-direct/adapter` 导出 |

DSHGO 面板使用 `ctx.dshGo` 的 panel / strip / action 接口；profile 配置写入沿用本仓库其他插件的 `vendor/yaml`，不联网、不上传密钥。

---

## 安装

### 方式一：从 tarball 安装（推荐）

先用 `npm pack` 生成 `dsh-workbuddy-direct-0.1.0.tgz`，然后：

```sh
dsh plugin --profile web add ./dsh-workbuddy-direct-0.1.0.tgz
```

### 方式二：从源码目录链接安装

```sh
dsh plugin --profile web add ./dsh-workbuddy-direct
```

（链接安装时 pnpm 会提示未解析的 peerDependencies，这是预期警告：运行时这些包由 DSH 自身提供。）

### 验证安装

```sh
dsh --profile web --dump-config | tail -20
# 末尾应出现：
# # == dsh-workbuddy-direct
# - id: workbuddy
#   name: dsh-workbuddy-direct
```

然后照常启动：

```sh
dsh web            # 或 dsh --profile web
```

卸载：`dsh plugin --profile web remove dsh-workbuddy-direct`。

---

## DSHGO 使用（面板）

装好后重启引擎，在 App 里：

1. 输入框上方胶囊「WorkBuddy」或「全部功能 → WorkBuddy 直连」打开面板。
2. 点「登录国内版」或「登录国际版」：面板会显示授权链接，点动作返回的链接在浏览器里完成登录；回来点「刷新状态」即可。也可以在 App 终端里跑 `dsh-workbuddy login --site workbuddy|workbuddy-ai`。
3. 点「同步模型」：把两个站点当前可见的模型写入 profile 的 `llm-pi-ai` 配置：
   - `workbuddy` → `http://127.0.0.1:7876/v1`，模型 ID 为裸名（如 `glm-5.3`）
   - `workbuddy-ai` → 同一网关，模型 ID 带 `workbuddy-ai/` 前缀（如 `workbuddy-ai/gpt-5.5`）
4. 在 App 的「引擎」页重启引擎，新模型才会出现在模型选择里。

状态条显示 `WorkBuddy 直连 · CN✓ AI✓`（登录站点打勾），网关未启动时显示告警。

网关端口可用环境变量 `WORKBUDDY_DIRECT_PORT` 覆盖（默认 `7876`）；网关 Key 读取 `WORKBUDDY_GATEWAY_KEY` → `WORKBUDDY_API_KEY` → `$DSH_HOME/.credentials.yaml` 的 `refs.WORKBUDDY_API_KEY`，未设置时只接受本机回环连接。

---

## 登录 WorkBuddy 账号

安装插件包后终端里即可使用 `dsh-workbuddy` 命令（若提示找不到命令，可运行 `npx dsh-workbuddy` 或直接用 `node <插件目录>/lib/cli.js`）。

### 浏览器授权登录（推荐）

```sh
# 国内版（copilot.tencent.com / www.workbuddy.cn 账号）
dsh-workbuddy login --site workbuddy

# 国际版（www.workbuddy.ai 账号）
dsh-workbuddy login --site workbuddy-ai

# 两个站点依次登录
dsh-workbuddy login --site all
```

命令会打印一条 WorkBuddy 官方登录链接（并尝试自动打开浏览器），在浏览器里用对应站点的账号完成登录后，终端会自动收到确认并保存凭据。

- 无图形界面 / SSH 环境：加 `--no-open` 只打印链接，把链接复制到任意浏览器打开即可。
- 登录等待最长 5 分钟，`Ctrl+C` 可取消。

### API Key 登录

```sh
# 国内版 Key：https://www.workbuddy.cn/profile/keys
dsh-workbuddy login --site workbuddy --api-key ck_xxxxxxxxxxxx

# 国际版 Key：https://www.workbuddy.ai/profile/keys
dsh-workbuddy login --site workbuddy-ai --api-key sk_xxxxxxxxxxxx

# 也可以把 Key 放在环境变量里，再省略 --api-key 的取值
WORKBUDDY_API_KEY=ck_xxx dsh-workbuddy login --site workbuddy --api-key
WORKBUDDY_AI_API_KEY=sk_xxx dsh-workbuddy login --site workbuddy-ai --api-key
```

- `ck_` / `pt_` 开头的 Key 会在线校验（读取 `/v3/config` 模型目录）后再保存；其他格式的 Key 无法读取目录，默认只做基本检查，可用 `--no-verify` 跳过校验。
- API Key 登录同样会和浏览器登录的凭据保存在同一个文件里，二者对每个站点二选一。

### 查看状态 / 模型 / 退出

```sh
dsh-workbuddy status                 # 查看两个站点的登录状态、账号、Token 到期时间
dsh-workbuddy status --json
dsh-workbuddy models                 # 列出可用模型（已登录时读取账号实时目录）
dsh-workbuddy models --site workbuddy-ai --refresh
dsh-workbuddy logout                 # 退出两个站点并删除本地凭据
dsh-workbuddy logout --site workbuddy
dsh-workbuddy --help
```

### 凭据保存位置

| 路径 | 说明 |
| --- | --- |
| `$DSH_HOME/workbuddy/auth.json` | 登录凭据（`DSH_HOME` 默认 `~/.dsh`），文件权限 `0600`，目录 `0700` |
| `$DSH_HOME/workbuddy/state.json` | 会话 ID 派生盐值、已记住的 11128 拒绝记录（`0600`） |
| `$DSH_HOME/workbuddy/*.lock` | 跨进程刷新令牌时使用的短时锁文件 |
| 环境变量 `DSH_WORKBUDDY_AUTH` | 覆盖 `auth.json` 的完整路径（CLI 与插件都生效） |

登录状态是**按站点独立**的：可以只登国内版、只登国际版，或两个都登。未登录的站点在 DSH 里调用时会得到 `ACCOUNT_SIGN_IN_REQUIRED` 错误，并提示对应的登录命令。

---

## 在标准 DSH 0.3 中使用（可选）

> DSHGO 用户请直接看上面的「DSHGO 使用（面板）」。本节只适用于把 `dsh-workbuddy-direct/adapter` 作为 LLM 适配器挂进标准 DSH 0.3 的场景。

插件挂载后，`ctx.llm` 中会出现两个提供方路由：

| 提供方路由（provider） | 站点 | 默认接口地址 |
| --- | --- | --- |
| `workbuddy` | WorkBuddy 国内版 | `https://copilot.tencent.com` |
| `workbuddy-ai` | WorkBuddy AI 国际版 | `https://www.workbuddy.ai` |

- **模型 ID** 直接使用 WorkBuddy 的模型 ID，例如国内版 `auto`、`glm-5.3`、`glm-5.3-flash`、`deepseek-v4.1-flash`、`deepseek-v4-pro`、`kimi-k3-1`、`hy3` 等；国际版 `default-model`、`gpt-5.5`、`gemini-3.1-pro`、`glm-5.3` 等。实际列表以账号的实时模型目录为准（`dsh-workbuddy models` 可查看）。
- **模型目录**：已登录账号会实时读取 WorkBuddy 的 `GET /v3/config`（跟随其 CLI 的模型列表），并按用户的权限、套餐显示可用模型与上下文窗口；企业账号的专属模型（`custom:...`）会自动附加。未登录或接口不可用时回退到内置的静态模型列表。
- **推理档位**：模型若支持深度思考，会暴露 `none`（关闭）、`low`、`medium`、`high`、`xhigh`、`max` 中该模型实际支持的档位与默认档位，由 DSH 的模型选择界面直接调节。
- **多模态**：支持读图的模型会声明 `image` 输入模态，DSH 传入的图片会经附件服务读取后以 base64 `image_url` 发给 WorkBuddy。
- **工具调用**：DSH 的工具 schema 会转成 OpenAI 风格的 `tools`；名称中带 `.`、`/` 等字符的工具会被临时改名并在响应里还原；不兼容的 JSON Schema（根级 union、无 `type` 等）会自动修正为对象 schema。
- **回放状态**：WorkBuddy 流式响应中的 `delta.extra_fields`（如思考签名）会合并保存到 `finish.replayState`，下一轮作为 assistant 消息的 `extra_fields` 原样回传。

### 插件配置

在 DSH 的 profile 配置中覆盖 `workbuddy` 行即可（见 `examples/cordis.patch.yml`）：

```yaml
- id: workbuddy
  name: dsh-workbuddy-direct
  config:
    authFile: ~/.dsh/workbuddy/auth.json
    hideHarnessName: true
    requestTimeoutMs: 1200000
    catalogTtlMs: 300000
    gateway:
      enabled: true
      host: 127.0.0.1
      port: 8787
      apiKey: ''
      defaultProvider: workbuddy
```

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `authFile` | `$DSH_HOME/workbuddy/auth.json` | 登录凭据文件路径，支持 `~` |
| `hideHarnessName` | `true` | 改写系统提示词、工具描述和消息里的 DSH / Claude Code / Codex 等框架名称，避免触发 WorkBuddy 的渠道校验（11128）。建议保持开启 |
| `requestTimeoutMs` | `1200000` | 单次流式对话请求超时（毫秒） |
| `catalogTtlMs` | `300000` | `/v3/config` 模型目录缓存时间（毫秒）；凭据文件变化会自动使缓存失效 |
| `gateway.enabled` | `false` | 是否在 DSH 进程内同时启动本地 OpenAI 兼容反代网关 |
| `gateway.host` / `gateway.port` | `127.0.0.1` / `8787` | 网关监听地址与端口 |
| `gateway.apiKey` | 空 | 客户端必须携带的 `Authorization: Bearer <key>`；为空时只允许本机回环地址访问 |
| `gateway.defaultProvider` | `workbuddy` | 请求里不带前缀的模型名走哪个站点 |

### 环境变量

| 变量 | 作用 |
| --- | --- |
| `DSH_HOME` | DSH 主目录，默认 `~/.dsh` |
| `DSH_WORKBUDDY_AUTH` | 登录凭据文件路径（优先于 `authFile` 默认值） |
| `WORKBUDDY_API_KEY` / `WORKBUDDY_AI_API_KEY` | `login --api-key` 未给出具体 Key 时，国内版 / 国际版分别读取的 API Key |
| `WORKBUDDY_APP_VERSION` / `WORKBUDDY_CLI_VERSION` | 覆盖国内版请求中伪装的客户端版本号（格式 `x.y.z`），默认 `5.13.2` / `2.185.0` |
| `WORKBUDDY_AI_APP_VERSION` / `WORKBUDDY_AI_CLI_VERSION` | 覆盖国际版客户端版本号，默认 `5.12.5` / `2.181.0` |

当 WorkBuddy 桌面端更新导致旧版本号被拒时，设置这些变量即可跟上新版本。

---

## 本地 OpenAI 兼容反代网关

有两种启动方式，接口完全相同：

1. **独立进程**（不需要启动 DSH 界面）：

   ```sh
   dsh-workbuddy serve --port 8787 --host 127.0.0.1 --api-key local-secret
   # 可选：--default-provider workbuddy-ai
   ```

2. **随 DSH 一起启动**：配置里把 `gateway.enabled` 设为 `true`（见上文配置与 `examples/cordis.patch.yml`）。

启动后：

| 接口 | 说明 |
| --- | --- |
| `GET /v1/models` | 列出两个站点的模型。默认站点的模型用裸 ID（如 `glm-5.3`），另一个站点的模型带前缀（如 `workbuddy-ai/gpt-5.5`） |
| `GET /v1/models/<id>` | 单个模型信息 |
| `POST /v1/chat/completions` | 对话补全，支持 `stream: true/false`、`tools`、`tool_choice`、`reasoning_effort`、`temperature`、`top_p`、`max_tokens`、`max_completion_tokens`、`stop`、`stream_options.include_usage`、`user` |
| `GET /health` | 健康检查 |

**模型路由**：`model` 写成 `<provider>/<模型 ID>` 可指定站点（`workbuddy/...` 或 `workbuddy-ai/...`）；不带前缀时走 `defaultProvider`。

**鉴权**：设置 `--api-key` / `gateway.apiKey` 后，所有 `/v1/*` 请求必须带 `Authorization: Bearer <key>`（或 `X-API-Key: <key>`）；未设置时只接受来自 `127.0.0.1` / `::1` 的连接。

**响应格式**：流式返回标准 `data: {...chat.completion.chunk...}` SSE 事件并以 `data: [DONE]` 结束；非流式返回 `chat.completion` JSON。深度思考内容放在 `reasoning_content`（流式与非流式均有），工具调用为标准 `tool_calls`，`finish_reason` 映射为 `stop` / `tool_calls` / `length`。

**示例**：

```sh
# 模型列表
curl -sS http://127.0.0.1:8787/v1/models -H 'Authorization: Bearer local-secret'

# 非流式对话（国内版）
curl -sS http://127.0.0.1:8787/v1/chat/completions \
  -H 'Authorization: Bearer local-secret' -H 'Content-Type: application/json' \
  -d '{"model":"glm-5.3","messages":[{"role":"user","content":"你好"}]}'

# 流式对话（国际版）
curl -sS -N http://127.0.0.1:8787/v1/chat/completions \
  -H 'Authorization: Bearer local-secret' -H 'Content-Type: application/json' \
  -d '{"model":"workbuddy-ai/gpt-5.5","stream":true,"messages":[{"role":"user","content":"Hi"}]}'
```

更多示例见 `examples/gateway-curl.sh`。

**OpenAI SDK / 客户端配置**：

```
Base URL: http://127.0.0.1:8787/v1
API Key : <你设置的网关 Key，任意非空字符串或留空>
Model   : glm-5.3 或 workbuddy-ai/gpt-5.5
```

---

## 工作原理

```
DSH Agent Loop
   │  GenerateOptions（messages / system / tools / reasoningEffort / maxTokens …）
   ▼
WorkBuddyAdapter.stream()
   │  1. 请求构造：system → messages、图片附件 → image_url(base64)、reasoning_effort、tools
   │  2. 请求改写：去框架名（hideDsh/unflag）、逗号停顿、kimi 空内容补空格、工具改名与 schema 修正
   │  3. 认证：确保 access token 有效（必要时先刷新）
   │  4. 发送：POST {endpoint}/v2/chat/completions，gzip 压缩 body，携带 WorkBuddy 客户端请求头
   │  5. 重试阶梯：401 → 刷新后重发；11128 → 系统提示移入首条 user 消息并记住；11153 → 工具结果后补空 assistant 回合
   │  6. 翻译：WorkBuddy SSE（OpenAI 风格 chunk） → DSH StreamChunk
   ▼
DSH StreamChunk（block-start / text-delta / reasoning-delta / tool-call-delta / block-end / usage / finish + replayState）
```

几个关键细节：

- **协议伪装**：所有请求都按 WorkBuddy 自家 CLI 的格式发送（`User-Agent: WorkBuddy/<app> <appName>/<app> CLI/<cli>`、`X-Product: SaaS`、`X-IDE-Type: WorkBuddy`、`X-IDE-Version`、`X-Agent-Purpose: conversation`、`X-Agent-Intent: craft`、`X-Agent-Type: main`、`X-Agent-Runtime: local-agent`、`X-Private-Data: true`、`X-Requested-With: XMLHttpRequest`、`X-Stainless-*` 等；企业账号附带 `X-Enterprise-Id` / `X-Tenant-Id`；API Key 账号附带 `X-API-Key`）。非此格式会被 WorkBuddy 以 10085 拒绝。
- **请求体 gzip**：`/v2/chat/completions` 要求 `Content-Encoding: gzip`，对话请求体一律压缩发送。
- **国际版活动标记**：WorkBuddy AI 的官方客户端会在每次发送的对话体中带 `extra_vars.growthEvent`（`chat_request_send`，id 等于该请求的 `X-Conversation-ID`）；插件按同样格式附加，国内版不带该字段。
- **工具强制选择**：被改名的工具会同步改写 OpenAI 风格的 `tool_choice`（对象形式或字符串形式），避免强制调用时名称不匹配。
- **会话/轮次 ID**：按账号作用域与盐值从首条用户消息、当前轮次内容确定性派生 `X-Conversation-ID`、`X-Conversation-Request-ID`；同一轮的各步（工具调用往返）共享一个轮次 ID，跨重启保持稳定，不同账号、不同会话互不相同。
- **令牌刷新**：WorkBuddy 的 refresh token 是一次性的，重复使用会以 `12153 refresh token revoked` 使登录失效。刷新通过进程内单飞 + 文件锁串行化，并在锁内重读存储：若别的进程已轮换则直接采用新令牌，不会重复消费；确认被拒时把该账号标记为 `invalid`，之后提示重新登录。
- **11128（渠道校验）**：先尝试改写提示词中的框架名称并加逗号停顿；仍被拒则把系统提示移入首条用户消息的 `<instructions>...</instructions>` 中，并把默认系统提示留给 WorkBuddy，同时按系统提示摘要记住该会话，后续请求直接采用该形态。
- **11153（对话必须以用户消息结尾）**：在工具结果和后续用户消息之间插入一个空的 assistant 消息后重试。
- **内容过滤**：`finish_reason: content_filter` 且没有可见内容时，过滤掉固定拒绝话术并返回 `CONTENT_REFUSED` 失败。
- **空回复**：正常结束却没有任何内容块时返回 `EMPTY_RESPONSE`（DSH 重试策略可重试）。
- **流内错误**：WorkBuddy 在 SSE 中返回的 `{code, msg}` 或 `{error:...}` 会转成带 `finish_reason: error` 的失败 chunk，并按文本映射 `RATE_LIMIT` / `SERVER` 等错误码。
- **失败码映射**：`WORKBUDDY` 的 HTTP 状态与错误文本映射到 DSH 的 `LlmError` 稳定失败码（`AUTH`、`ACCOUNT_SIGN_IN_REQUIRED`、`RATE_LIMIT`、`QUOTA`、`CONTEXT_WINDOW_EXCEEDED`、`SERVER`、`TIMEOUT`、`TRANSPORT`、`INVALID_REQUEST`、`ABORTED`、`CONTENT_REFUSED`、`EMPTY_RESPONSE`、`STREAM_CLOSED` 等），并保留 HTTP 状态与 request id。

---

## 已知限制

- **协议跟随客户端版本**：本插件按 WorkBuddy 桌面端当前协议实现（客户端版本见上文环境变量）。若 WorkBuddy 更新协议或强制升级客户端，可能需要调整版本号或等待插件更新。
- **不绕过账号风控与额度**：模型可用性、深度思考档位、图片能力、额度与安全过滤都由 WorkBuddy 账号本身决定；企业专属模型只有对应企业账号可见，且 `custom:` 模型的请求头与普通模型略有不同。
- **API Key 的能力差异**：只有 `ck_` / `pt_` 开头的 Key 能读取 `/v3/config` 实时模型目录；其他 Key 只能看到插件内置的静态模型列表。
- **浏览器登录需要本机浏览器**：在无图形界面的服务器上请使用 `--no-open` 并手动复制链接，或改用 API Key 登录。
- **非官方实现**：WorkBuddy 可能随时调整接口、请求头或风控策略；本项目不保证永久可用，也不对账号封禁等后果负责。

---

## 开发与测试

```sh
cd dsh-workbuddy-direct
npm install          # 安装测试用的 @deepseek-ai/dsh-llm 与 @deepseek-ai/schemastery（devDependencies）
npm test             # node --test，全部使用本地 mock WorkBuddy 服务，无需真实账号与网络
npm run check        # 语法检查
npm pack             # 生成 dsh-workbuddy-direct-0.1.0.tgz
```

目录结构：

```
dsh-workbuddy-direct/
├── package.json           # dsh.bundle 声明、bin、exports、devDependencies
├── cordis.patch.yml       # 组合包配置层：插入 id 为 workbuddy 的插件行
├── locale/{en,zh}.json    # 插件标题与描述
├── lib/
│   ├── index.js           # 插件入口：Config schema、WorkBuddyAdapter、apply()
│   ├── cli.js             # dsh-workbuddy 命令行（login/status/logout/models/serve）
│   ├── gateway.js         # 本地 OpenAI 兼容反代网关
│   ├── sites.js           # 两个站点的定义、客户端版本号、模型静态列表
│   ├── auth.js            # 浏览器登录、API Key 账号、令牌刷新与单飞/锁
│   ├── store.js           # auth.json / state.json、原子写、文件锁
│   ├── client.js          # fetch 超时封装、WorkBuddy 响应信封解析
│   ├── catalog.js         # /v3/config 模型目录解析与缓存
│   ├── request.js         # DSH GenerateOptions / OpenAI body → WorkBuddy 请求体
│   ├── rewrite.js         # 提示词与工具改写、会话 ID 派生
│   ├── chat.js            # 请求头、gzip 发送、401/11128/11153 重试
│   ├── sse.js             # SSE 事件解析
│   └── stream.js          # WorkBuddy SSE → DSH StreamChunk 翻译
├── examples/
│   ├── cordis.patch.yml   # 开启内嵌网关的覆盖层示例
│   └── gateway-curl.sh    # 网关 curl 调用示例
└── test/                  # node --test 测试（含可编排的 WorkBuddy mock 服务）
```

测试覆盖：浏览器登录轮询（11217）、令牌刷新轮换与 12153 失效标记、模型目录解析与缓存、提示词/工具改写、流式翻译（reasoning、text、tool_calls、extra_fields、content_filter）、401/11128/11153 重试、DSH 适配器（模型解析、错误码、EMPTY_RESPONSE）、网关（鉴权、模型列表、流式/非流式、工具调用、错误映射、前缀路由）以及 CLI 各子命令。

---

## License

[MIT](./LICENSE)
