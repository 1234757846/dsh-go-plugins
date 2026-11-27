# wb-aggregate — 手机 API Key 聚合网关

把手机上的 **WorkBuddy 3 个账号**聚合成一个 OpenAI 兼容网关。对外只有一个地址、一个虚拟 Key；
遇到**限流 / 额度不足 / 无权限 / 上游 5xx** 时自动无感换下一个账号重试，**模型 id 始终不变**。

## 架构

```
任意 OpenAI 客户端 ──→ wb-aggregate (:7874) ──→ WorkBuddy (:7863) ──→ 3 个上游账号
                               │
                               └─ DSH 插件「聚合网关」：跟随系统语言，看额度/用量
```

WorkBuddy 自己就是 OpenAI 兼容网关并带账号池；这一层在它之上加了「按失败强制换号」的保证：
遇到可重试错误就通过 WorkBuddy 的 `/panel/api/accounts/<uid>/pause|resume` 让下一个账号顶上，
用同一个请求体、同一个模型 id 重放，调用方完全无感。

## 启动

```sh
cd /root/workspace/wb-aggregate
node bin/start.mjs
# 或常驻后台：
~/.dsh/dsh-go/wb-aggregate/start.sh
```

- 接口：`http://127.0.0.1:7874/v1`（`/v1/models`、`/v1/chat/completions`）
- 健康检查：`/healthz`；统计：`/stats`（账号额度、用量、换号次数）
- 虚拟 Key：默认不校验；设 `WB_AGG_KEY=xxx` 后要求 `Authorization: Bearer xxx`
- 环境变量：`WB_PORT`（默认 7874）、`WB_HOST`、`WB_UPSTREAM`、`WB_TIMEOUT`、`WB_ROTATE=0` 关闭轮换

## DSH 插件

`local-aggregate` 在输入框上方有胶囊「聚合」和状态条，点开面板可看：
在线状态、账号数、自动换号次数、累计积分、总 Token、成功率、每个账号的额度与状态。
中英文随 App 系统语言切换。代码在 `../dsh-go-plugins/packages/local-aggregate/`（如已并入合集）。

## 安全

- 真实账号 Key 只在本机 WorkBuddy 网关内部使用，聚合层只读它的 panel API 和转发请求
- 不上传任何密钥；所有请求都走 loopback
