# DSH Go 插件合集

给 [dsh-go](https://github.com/) 手机 App 写的一小套本地插件。插件跑在手机上的 DSH 引擎里（Node），App 只负责画界面。

| 插件 | 干什么 |
|---|---|
| [`local-chat-vault`](packages/local-chat-vault) | **对话随身带**：把全部对话备份到手机存储，并同步到一个网盘（任意 WebDAV）账号；换手机时把对话、模型配置、API Key、账号登录态和插件本身一起带过去 |
| [`local-workbuddy`](packages/local-workbuddy) | **WorkBuddy 网关**：把手机上 WorkBuddy 控制台的 OpenAI 兼容网关接进 DSH，状态条、原生面板、模型发现、一键同步模型清单、自动签到 |
| [`wb-aggregate`](packages/wb-aggregate) | **聚合网关服务**：把 WorkBuddy 多账号聚合成单一 OpenAI 兼容接口，限流/额度不足/无权限自动无感换号，模型 id 不变 |
| [`local-aggregate`](packages/local-aggregate) | **聚合网关插件**：在 DSH 里看聚合网关的额度与用量，界面跟随系统语言 |

两个插件都能在 dsh-go 的原生界面里出现：输入框上方的状态条、胶囊、面板、对话「信息」里的操作项。

## 安装

插件是普通的 npm 包目录，装进当前 profile 即可（本机引擎用的是 `web`）：

```sh
git clone <this repo> ~/dsh-go-plugins
dsh plugin --profile web add ~/dsh-go-plugins/packages/local-chat-vault
dsh plugin --profile web add ~/dsh-go-plugins/packages/local-workbuddy
```

改完 `lib/` 里的代码要在 App 的「引擎」页重启一次引擎才会重新加载。

## local-chat-vault 快速上手

1. 打开 App →「全部功能」→「对话随身带」→「立即备份」，对话会写进手机「下载/DSH-Go/对话备份」。
2. 想让它跟着账号走：点「登录网盘」，把弹出的命令粘到 App 的「终端」里跑一次
   （WebDAV 地址、账号、应用密码各填一次，密码只写在本机 `~/.dsh/dsh-go/chat-vault-sync.json`，权限 600）。
3. 换新设备：装好插件、跑一次登录，再跑 `bin/restore.mjs`，模型配置和账号一起回来。

细节和限制见 [`packages/local-chat-vault/README.md`](packages/local-chat-vault/README.md)。

## local-workbuddy 快速上手

1. 在手机的 WorkBuddy 控制台里启动网关（默认 `http://127.0.0.1:7863/v1`）。
2. 凭据里放好 `WORKBUDDY_API_KEY`（`~/.dsh/.credentials.yaml` 的 `refs`，或用同名环境变量）。
3. 输入框上方出现「WorkBuddy N 模型」，点开面板就能刷新模型、同步到 DSH、签到、试一次补全。

细节见 [`packages/local-workbuddy/README.md`](packages/local-workbuddy/README.md)。

## 在鸿蒙 / 卓易通上

见 [`docs/zhuoyitong.md`](docs/zhuoyitong.md)：APK 走卓易通时本机引擎能用，但两个 App 之间的
`127.0.0.1` 不一定互通，需要用 `bin/set-url.mjs` 把网关地址指到控制台实际监听的地址。

## 许可

MIT，见 [LICENSE](LICENSE)。`packages/*/vendor/yaml` 是从 [eemeli/yaml](https://github.com/eemeli/yaml) 内置的第三方库，遵循它自己的 ISC 许可（见各自目录下的 `LICENSE`）。

## 说明

- 插件只通过 DSH 提供的 `ctx.dshGo` 接口和文件系统工作，不上报任何数据；网盘同步是直连你自己填的 WebDAV 地址。
- 仓库里不含任何密钥、账号或设备信息；`~/.dsh` 下的真实配置不会进版本库（见 `.gitignore`）。
