# 鸿蒙 6 / 卓易通上的注意事项

两台设备都用卓易通（Android 兼容层）跑 APK 时，这套插件仍然可用，但有两处和真 Android 不同。

## 1. 本机引擎照常

`local-chat-vault` 和 `local-workbuddy` 都跑在 dsh-go 自带的本机引擎里（Linux 环境）。只要那台设备的
dsh-go 能启动本机引擎，插件的状态条、面板、菜单项就都在。

安装方式与 Android 一样：

```sh
tar xzf 对话随身带-插件包.tgz -C ~/.dsh/dsh-go/plugins/
dsh plugin --profile web add ~/.dsh/dsh-go/plugins/local-chat-vault
dsh plugin --profile web add ~/.dsh/dsh-go/plugins/local-workbuddy
```

## 2. WorkBuddy 的 loopback 可能不通

WorkBuddy 控制台（`com.workbuddy2api.panel`）在本机开网关，默认 `http://127.0.0.1:7863/v1`。
卓易通可能给每个 App 独立的网络命名空间，这时 DSH 引擎里的 `127.0.0.1` 到不了控制台。

判断方法：面板「模型账号」→ **测网关**

- 「网关通了 · N 个模型」：没问题。
- 「连不上」：把地址指到控制台实际监听的地址：

```sh
node ~/.dsh/dsh-go/plugins/local-chat-vault/bin/set-url.mjs http://<主机>:7863/v1
```

改完重启引擎。命令会保留旧配置（`.bak-<时间戳>`）并顺手探测一次。

## 3. 实在连不通

把默认模型换成直连供应商（如千问 / DeepSeek），它们的 Key 和地址也会随 `local-chat-vault` 一起搬过去，
不依赖本机任何 App。

## 4. ADB 相关能力

`local-workbuddy` 会用 ADB 拉起控制台 App。卓易通环境下若没有可用的 ADB 通道，自动拉起会失败并
在面板提示，手动打开控制台即可，不影响其他功能。
