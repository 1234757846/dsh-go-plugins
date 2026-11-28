# 浏览器桥接（local-browser-bridge）

把浏览器桥接内置进 dsh-go 引擎：助手用 `browser` 工具直接驱动手机浏览器上网搜索、读页面、点按填写。桥接默认关闭，面板或工具里一键开关；只监听 `127.0.0.1:8790`。

- 引擎侧：`lib/`，一个无第三方依赖的 HTTP + WebSocket 服务，注册 `browser` 工具和两个原生面板。
- 浏览器侧：`extension/`，Firefox（MV2）与 Chromium 系（MV3）共用一套代码，配对后主动连回引擎。
- 安装包：`release/`，`.xpi` / `.zip` / `.crx`，由 `node extension/build.mjs` 生成。

## 最快路径：让助手用浏览器搜东西

1. 重启一次引擎（设置 → 引擎 → 重启），让新装的插件代码生效。
2. 打开「全部功能 → 浏览器桥接」，点「开启桥接」，再点「生成配对码」。
3. 在浏览器里装扩展（见下一节），弹窗里填 `http://127.0.0.1:8790` 和配对码。
4. 对助手说「用浏览器搜一下 XXX」，它会调用：

```
browser { action: "search", text: "今天的天气", engine: "bing" }
```

`search` 会开一个新标签页、等页面加载、收回标题 / 链接 / 正文，只把结果交给模型，不把整页塞进上下文。

## 装浏览器扩展

面板「安装扩展」页有可直接复制的下载地址（桥接开着时由引擎自己提供）：

| 浏览器 | 文件 | 装法 |
|---|---|---|
| Firefox（桌面 / Android） | `browser-bridge-firefox.xpi` | 用 Firefox 打开地址直接安装；正式版要求已签名，未签名包需 Firefox Nightly/Beta 并在 `about:config` 关掉 `xpinstall.signatures.required` |
| Chromium 系（Chrome / Edge / Kiwi 等） | `browser-bridge-chromium.zip` | 解压后在 `chrome://extensions` 打开开发者模式 →「加载已解压的扩展程序」 |
| 同上 | `browser-bridge-chromium.crx` | 拖进扩展页（部分版本需开发者模式） |

也可以走 GitHub Releases：

```sh
node extension/build.mjs      # 生成 release/ 里的安装包
node extension/publish.mjs    # 有 gh 就直接建 release；没有会打印手动步骤
```

发布后把 `release/releases.json` 里的地址填进发布说明即可；面板的「安装扩展」页会显示本地下载地址（桥接关闭时下载不可用）。

## 配对与令牌

- 配对码 8 位、5 分钟有效、**只能用一次**，用掉或错误 3 次立即作废。
- 每个浏览器安装换到**自己独立的令牌**（`bb_` + 48 位十六进制），服务端只存 SHA-256。
- 面板里逐个「吊销」；吊销后那条连接立即断开，重连返回 4003。
- 令牌只存在扩展的 `storage.local` 里，不进 URL、不进日志。

## 工具动作

| 动作 | 作用 | 要审批 |
|---|---|---|
| `status` / `enable` / `disable` / `pair` / `installs` / `revoke` | 桥接自身管理 | 否 |
| `search` | 开新标签页搜索，返回结果与正文 | 否 |
| `open` / `navigate` / `back` / `forward` / `reload` / `tabs` / `tab.select` / `tab.info` | 导航与标签页 | 否 |
| `snapshot` | 只返回带 `aria-ref` 的可交互元素清单 | 否 |
| `read` / `links` / `screenshot` / `wait` / `scroll` | 读正文、链接、截图、等条件 | 否 |
| `click` / `fill` / `select` / `key` / `dialog` / `cookies` | 改页面或碰凭据 | **是** |

`snapshot` 的输出长这样，每行一个元素，模型直接拿 `ref` 操作：

```
页面：登录
URL：https://example.com/login
可交互元素 3 个（用 ref 操作）：
e1 textbox 「邮箱」 = "a@b.com"
e2 textbox 「密码」 = "•••"
e3 button 「登录」
```

## 安全边界

- **只监听 `127.0.0.1`**，局域网和公网连不进来；端口默认 8790。
- **敏感命令走原生审批**：工具在 `execute` 里调 `ctx.approval.request`，用户拒绝就抛错并停下，不换别的办法绕过。
- **cookies 只回元数据**（名字、域、路径、过期、Secure/HttpOnly/Session），真值永远留在浏览器；Firefox Android 没有 cookies API 时只回 `document.cookie` 的名字。
- **脱敏**：正文回传、日志、错误信息都过 `lib/redact.js`——Bearer/JWT、`token=`、长 hex/base64、证件号、卡号、日志里的邮箱和手机号都会遮掉。
- 密码框在 snapshot 里只显示 `•••`；配对码和令牌不会写进面板、日志或工具输出。

## 已知限制（说实话的部分）

- **Firefox 正式版要求扩展签名**：未签名 `.xpi` 只能在 Nightly/Beta 或关闭签名检查的版本上装；要正式分发得走 AMO 签名。
- **弹窗接管是「拦截 + 按策略代答」**：`main-world.js` 覆盖 `alert/confirm/prompt`，页面弹窗会被记录，并按 `dialog` 动作设的策略自动接受或关闭。浏览器自己的原生 UI（权限询问、下载确认）控制不了。
- **Chromium MV3 靠 offscreen 文档保活**：service worker 30 秒空闲会被回收，所以连接放在 offscreen 文档里；Firefox MV2 后台页常驻，没有这个问题。
- **截图依赖 `tabs.captureVisibleTab`**：不支持这个 API 的浏览器（部分 Firefox Android 版本）会直接报错，不会假装成功。
- **正文只在主文档**：iframe 里的内容不读；跨域 iframe 也读不到。
- **端口被占用**时面板会显示错误，改端口可以在 `~/.dsh/dsh-go/browser-bridge/state.json` 里改 `port` 后重启引擎。

## 开发

```sh
node extension/build.mjs        # 打包 .xpi / .zip / .crx（自签 RSA，密钥在 extension/.key.pem）
node test/ws.test.mjs           # WebSocket 分帧
node test/bridge.test.mjs       # 配对、令牌、吊销、超时、脱敏、下载
node test/tool.test.mjs         # 工具动作、审批、搜索、截图落盘
node $DSH_HOME/skills/dsh-go-plugin/kit/bin/check.mjs . --load   # 清单与视图
```

装进引擎：`dsh plugin --profile web add "$PWD"`；改 `lib/` 后要重启引擎，改 `package.json` 清单会自动重读。

数据目录：`~/.dsh/dsh-go/browser-bridge/`（`state.json` 与 `shots/`）。
