# DSGO BETTER · 虚拟机中心（local-dsgo-better）

给 dsh-go 手机 App 加一个「这台手机到底能不能跑虚拟机」的原生面板。所有结论都来自
`tools/vmctl.py` 的真实探测，不猜：能跑就说能跑，跑不了就说清卡在哪一步。

- 引擎侧：`lib/`，注册两个原生面板（虚拟机中心 / 这条路怎么走）和输入框上方的状态条。
- 探测脚本：`tools/vmctl.py`，只读本机信息（内核、`/proc`、KVM、容器/权限、已装的虚拟化 App），
  不下载、不安装、不改系统。
- 状态条会显示当前运行中的虚拟机数量；没有就显示「鸿蒙 · Windows · Linux」。

## 面板里有什么

| 面板 | 内容 |
|---|---|
| 虚拟机中心 | 本机能力体检（KVM / 权限 / 子进程限制）、模板列表（Linux、Windows、OpenHarmony）、运行中与已停止的实例 |
| 这条路怎么走 | 按体检结果给出的可执行路线：本机直跑、Winlator（Wine + Box64）、远程主机，各自的前提与限制 |

## 安装

```sh
dsh plugin --profile web add ~/dsh-go-plugins/packages/local-dsgo-better
```

装完去 App「设置 → 引擎 → 重启引擎」一次，然后「全部功能 → DSGO BETTER · 虚拟机」。

`vmctl.py` 默认从包内的 `tools/vmctl.py` 找；想用别的副本就设环境变量 `DSGO_BETTER_VMCTL`。

## 说明

- 需要 `python3`；检测 ADB 相关能力时用到 `adb`，没有就跳过，不影响面板打开。
- 探测结果缓存 30 秒，面板里点「重新体检」可强制刷新。
- 插件只读本机信息，不上报任何数据。
