# local-workbuddy — 在 DSH 里用上 WorkBuddy 网关

WorkBuddy 控制台（手机上的 `com.workbuddy2api.panel`）会在本机开一个 OpenAI 兼容网关，
默认 `http://127.0.0.1:7863/v1`，密钥是控制台里生成的 API Key。这个插件把它接进 DSH：

- 输入框上方一条状态：`WorkBuddy 19 模型 · 已签` / `WorkBuddy 未连接`（点一下打开面板）
- 输入框上方胶囊「WorkBuddy」：常驻，随时打开面板
- 免费与否看网关的**实际计费**，不看名字：`/panel/api/models` 的 `promo_credits` / `promo_factor`
  才算数（`cn:hy4flash-free` 标价 x0.03，实际限时免费），所以显示「限时免费」而不是「x0.03」
- 模型名里**不再写倍率**：倍率只是标价，和实际扣费常不一致（例如有每日免费额度时实测 0 积分）。
  倍率、实测扣费、上下文、看图、思考都放在面板列表的第二行
- 同名模型才会加「中国 / 国际」区分（`cn:hy4flash` 和 `global:hy4flash`），其余保持最短
- 模型名统一成「中文厂商前缀」：智谱 GLM-5.3、DeepSeek V4.1 Flash、Kimi K3.1 Pro、MiniMax M3.1 Flash、混元 HY4、小米 MiMo……（id 不变，只改显示名）
- **状态条只在这条对话走 WorkBuddy 网关时出现**：判定是 provider（19 个网关模型任选都算），
  新对话看 profile 里的默认模型；走千问等直连 provider 时不显示（App 收到空文本会把状态条收起来），
  胶囊不受影响、一直常驻
- 面板（全部功能 / 对话详情「插件」页签）：在线状态、网关地址、密钥、延迟、模型清单、
  账号切换，以及这些动作：
  - **刷新**：重新探测网关，列出它现在真实的模型（每次打开面板、每 45 秒自动刷）
  - **检测模型**：逐个用 `ping` 实测，只有真能出字的才算可用
  - **同步可用**：只把检测可用的模型写进本机 profile 的 `cordis.patch.yml`
    （provider `workbuddy`，`apiKeyEnv: WORKBUDDY_API_KEY`），写前备份 `.bak`；
    **改完要在 App 的「引擎」页重启引擎，新模型才会出现在模型选择里**
  - **签到**：调控制台自己的单账号签到接口，失败/已签都会如实说明并刷新积分
  - **刷新**：重新探测网关，列出它现在真实的模型

## 模型可用性检测

点「检测模型」后，插件给每个模型发一次极小的补全，只有真能出字的才算可用；
`503 no_healthy_account` / `400 model_unavailable` 会被判为不可用并从同步里剔除。
检测走低并发 + 对瞬时错误串行重试，结果按当天缓存在 `~/.dsh/dsh-go/workbuddy-model-check.json`，
当天重复打开面板不会重复消耗积分。「同步可用」按钮在没检测过时也会先检测一遍。

## 自动拉起 App

Android 的 binder 不在这个 Ubuntu 环境里，插件用 ADB 客户端（ADB 自动连接插件维护的那条通道）
执行 `am start com.workbuddy2api.panel/.MainActivity`。网关没响应时最多每 10 分钟试一次，
失败原因（没有 adb / ADB 没连上 / am 报错）会写在面板的提示里。

## 自动签到

控制台本身有 9:00 / 21:00 的定时签到（面板「定时任务」）。这个插件再兜一层：
引擎每次探测网关时，如果控制台说「今天还没签」，就补签一次，每天最多 3 次、
结果记在 `$DSH_HOME/dsh-go/workbuddy-checkin.json`，不会重复打接口。
也就是说：App 被杀 / 手机重启导致当天没跑定时任务，只要你打开 DSH 用一下，当天就不会漏签。

## 依赖

- 网关要开着：WorkBuddy 控制台里启动网关，端口 7863
- 凭据里要有 `WORKBUDDY_API_KEY`（插件从 `$DSH_HOME/.credentials.yaml` 的 `refs` 里读，
  也可以用同名环境变量覆盖）
- 换网关地址：给引擎设置环境变量 `WORKBUDDY_BASE_URL=http://127.0.0.1:7863/v1`

## 安装 / 卸载

```sh
dsh plugin --profile web add "$HOME/.dsh/dsh-go/plugins/local-workbuddy"
dsh plugin --profile web remove local-workbuddy   # 卸载后再删目录
```

改 `lib/` 里的代码后，在 App「引擎」页重启引擎生效；只改 `package.json` 清单会自动重读。

## 说明

- 插件代码跑在引擎里（Node），只用 `fetch` 和本机文件，不联网到别处，不上传密钥；
  面板和状态条里只显示「已配置 / 未配置」，不显示密钥本身。
- 写配置用的是 YAML 文档 API（`vendor/yaml` 是 yaml@2.9.1 的 dist，MIT），
  保留文件里原有注释和其他 provider 条目。
