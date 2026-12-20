# DSH Go 插件合集

给 [dsh-go](https://github.com/) 手机 App 写的一小套本地插件。插件跑在手机上的 DSH 引擎里（Node），App 只负责画界面。

| 插件 | 干什么 |
|---|---|
| [`local-auto-login`](packages/local-auto-login) | **自动登录**：保存站点账号后一键自动填表登录，通用表单 + CSRF 隐藏字段，cookie 只留在本机；密码在终端输入一次，不进对话和视图 |
| [`local-dsh-kit`](packages/local-dsh-kit) | **DSH 工具箱（合并版）**：把 WorkBuddy 网关（单账号 + 多账号聚合）、对话备份与记忆、内置搜网页合成一个插件；插件内自带设备授权登录、模型可用性检测、签到、额度，搜索直连 Bing，不依赖控制台 App 和浏览器扩展 |
| [`local-chat-vault`](packages/local-chat-vault) | **对话随身带**：把全部对话备份到手机存储，并同步到一个网盘（任意 WebDAV）账号；换手机时把对话、模型配置、API Key、账号登录态和插件本身一起带过去 |
| [`local-workbuddy`](packages/local-workbuddy) | **WorkBuddy 网关**：把手机上 WorkBuddy 控制台的 OpenAI 兼容网关接进 DSH，状态条、原生面板、模型发现、一键同步模型清单、自动签到 |
| [`wb-aggregate`](packages/wb-aggregate) | **聚合网关服务**：把 WorkBuddy 多账号聚合成单一 OpenAI 兼容接口，限流/额度不足/无权限自动无感换号，模型 id 不变 |
| [`local-aggregate`](packages/local-aggregate) | **聚合网关插件**：在 DSH 里看聚合网关的额度与用量，界面跟随系统语言 |
| [`local-browser-bridge`](packages/local-browser-bridge) | **浏览器桥接**：把 `browser` 工具内置进引擎，助手直接驱动手机浏览器搜索、读页面、点按填写；一次性配对码换本机令牌，敏感命令走原生审批 |
| [`local-dsgo-better`](packages/local-dsgo-better) | **DSGO BETTER · 虚拟机中心**：体检本机能不能跑虚拟机，管 Linux / Windows / OpenHarmony 模板，按真实探测结果给可执行的路线 |
| [`dsh-workbuddy-direct`](packages/dsh-workbuddy-direct) | **WorkBuddy 双服适配器**：把国内版与国际版账号直接注册为 DSH 的 `workbuddy` / `workbuddy-ai` 模型提供方，支持浏览器/API Key 登录、实时模型目录、深度思考、工具调用，并自带 OpenAI 兼容反代网关 |

这些插件都能在 dsh-go 的原生界面里出现：输入框上方的状态条、胶囊、面板、对话「信息」里的操作项。

## 一键安装（含聚合网关）

在 DSH 的**终端**里执行一条命令即可：克隆、装插件、把 WorkBuddy provider 指向聚合网关全部自动完成：

```sh
git clone https://github.com/1234757846/dsh-go-plugins.git ~/dsh-go-plugins
cd ~/dsh-go-plugins && bash install.sh
```

然后去 App「**设置 → 引擎 → 重启引擎**」一次。重启后：

- DSH 里选 WorkBuddy 模型，请求走 `http://127.0.0.1:7874/v1`（聚合网关）
- 遇到限流 / 额度不足 / 无权限自动换下一个账号，**模型 id 不变**
- 输入框上方出现胶囊「聚合」和状态条，点开面板看额度、用量、换号次数（界面跟随系统语言）

`install.sh` 做的事：装 `local-workbuddy` + `local-aggregate` 两个插件；用仓库自带的 `vendor/yaml`
把 `cordis.patch.yml` 里 WorkBuddy 的 `baseURL` 改成 7874（改动前备份 `.bak-before-aggregate`）。
聚合网关本身内嵌在 `local-aggregate` 插件里，引擎启动即启动，不需要单独跑服务。

## 手动安装（不用脚本）

插件是普通的 npm 包目录，装进当前 profile 即可（本机引擎用的是 `web`）：

```sh
dsh plugin --profile web add ~/dsh-go-plugins/packages/local-workbuddy
dsh plugin --profile web add ~/dsh-go-plugins/packages/local-aggregate
```

再把 `cordis.patch.yml` 里 `providers.workbuddy.baseURL` 改成 `http://127.0.0.1:7874/v1`。
改完在 App 的「引擎」页重启一次。

## local-auto-login 快速上手

1. 装插件并重启引擎：`dsh plugin --profile web add ~/dsh-go-plugins/packages/local-auto-login`
2. 终端里录一次密码（不回显）：`node ~/dsh-go-plugins/packages/local-auto-login/bin/add.mjs`
3. 「全部功能 → 自动登录」→ 填网址和账号 →「保存站点」→ 选中 →「登录」。网址只填域名也行，会自动补 `https://`，并自动尝试 `/login`、`/signin` 等登录路径。

适合 GitHub 这类服务端渲染的登录页；需要 JS 渲染、验证码或 2FA 的站点会明确提示，
请在浏览器里手动完成。密码与 cookie 只存本机 `~/.dsh/dsh-go/auto-login/`（600）。

## local-dsh-kit 快速上手（合并版，推荐）

一个插件包含：WorkBuddy 网关（单账号 + 多账号聚合）、对话备份与记忆、内置搜网页。

1. 安装并重启引擎：`dsh plugin --profile web add ~/dsh-go-plugins/packages/local-dsh-kit`
2. 「全部功能 → 网关」→「登录 WorkBuddy」，在浏览器完成授权后回来点「完成登录」。
3. 点「检测模型」逐个测可用性（不可用的会标出原因）；点「同步到 DSH」只写入可用的模型。
4. 点「切到插件网关」，再重启一次引擎：聊天 / 模型 / 签到 / 额度都由插件直连上游，不再经过控制台 App。
5. 「搜网页」胶囊只把搜索指令放进输入框，由插件内置搜索（`127.0.0.1:7875`，Bing + 网页正文）完成，不需要浏览器扩展。

它合并了 `local-workbuddy`、`local-aggregate`、`local-browser-bridge` 的搜索部分和 `local-chat-vault`；
旧插件仍保留在本仓库，可继续单独安装。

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

## local-browser-bridge 快速上手

1. 装插件并重启引擎：`dsh plugin --profile web add ~/dsh-go-plugins/packages/local-browser-bridge`。
2. 「全部功能 → 浏览器桥接」→「开启桥接」→「生成配对码」。
3. 手机浏览器装扩展（`node extension/build.mjs` 生成的 `.xpi` / `.zip` 在 `release/`），填配对码连回引擎。

只监听 `127.0.0.1:8790`；cookie 只回元数据，敏感命令走 App 原生审批。细节见
[`packages/local-browser-bridge/README.md`](packages/local-browser-bridge/README.md)。

## local-dsgo-better 快速上手

「全部功能 → DSGO BETTER · 虚拟机」→「重新体检」，先看这台手机能不能跑虚拟机，再按「这条路怎么走」挑路线。
需要 `python3`。细节见 [`packages/local-dsgo-better/README.md`](packages/local-dsgo-better/README.md)。

## dsh-workbuddy-direct 快速上手

这个插件是 **DSHGO 原生面板插件**（DSH 0.2.x 引擎，和本仓库其他插件一样用 `ctx.dshGo`）；主入口直接反代 WorkBuddy 官方 API，不依赖手机控制台 App。

1. 装进当前 profile：`dsh plugin --profile web add ./packages/dsh-workbuddy-direct`，重启引擎。
   - 也可以走 DSH 插件市场的「发现」：插件页 →「实验性插件」打开「自定义插件索引」→ 发现 → 添加索引源
     `https://cdn.jsdelivr.net/gh/1234757846/dsh-go-plugins@main/index.json`（或 `https://github.com/1234757846/dsh-go-plugins`），
     搜「WorkBuddy 直连」即可安装。
2. App 里打开「全部功能 → WorkBuddy 直连」或输入框上方的「WorkBuddy」胶囊，点「登录国内版」/「登录国际版」，用返回的链接在浏览器授权；也能在终端跑 `dsh-workbuddy login --site workbuddy|workbuddy-ai`。
3. 点「同步模型」：把 `workbuddy`（国内版）和 `workbuddy-ai`（国际版）两个路由及模型写进 profile，再在「引擎」页重启一次。
4. 插件自带 `127.0.0.1:7876/v1` 的 OpenAI 兼容反代；端口可用 `WORKBUDDY_DIRECT_PORT` 覆盖。标准 DSH 0.3 用户可挂载 `dsh-workbuddy-direct/adapter` 导出，直接用 `LlmAdapter`。

完整配置、环境变量、协议细节与测试方法见 [`packages/dsh-workbuddy-direct/README.md`](packages/dsh-workbuddy-direct/README.md)。

## 在鸿蒙 / 卓易通上

见 [`docs/zhuoyitong.md`](docs/zhuoyitong.md)：APK 走卓易通时本机引擎能用，但两个 App 之间的
`127.0.0.1` 不一定互通，需要用 `bin/set-url.mjs` 把网关地址指到控制台实际监听的地址。

## 许可

MIT，见 [LICENSE](LICENSE)。`packages/*/vendor/yaml` 是从 [eemeli/yaml](https://github.com/eemeli/yaml) 内置的第三方库，遵循它自己的 ISC 许可（见各自目录下的 `LICENSE`）。

## 说明

- 插件只通过 DSH 提供的 `ctx.dshGo` 接口和文件系统工作，不上报任何数据；网盘同步是直连你自己填的 WebDAV 地址。
- 仓库里不含任何密钥、账号或设备信息；`~/.dsh` 下的真实配置不会进版本库（见 `.gitignore`）。
