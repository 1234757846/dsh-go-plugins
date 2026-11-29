# 自动登录（local-auto-login）

给 dsh-go 手机 App 的本地插件：保存站点账号后，一键自动填表登录，cookie 只留在本机。

## 装法

```sh
dsh plugin --profile web add ~/.dsh/dsh-go/plugins/local-auto-login
```

然后去 App「设置 → 引擎 → 重启引擎」。

## 用法

1. 终端里添加站点（网址可只填域名，会自动补 `https://`；密码不回显，不经过对话）：

   ```sh
   node ~/.dsh/dsh-go/plugins/local-auto-login/bin/add.mjs
   ```

2. App →「全部功能 → 自动登录」：点一下站点选中它 →「登录」。
3. 「抓页面」可以带着已保存的 cookie 请求一次，确认登录态还在。

面板不收集密码，也不依赖 App 的输入框组件；站点列表来自终端添加的结果。

## 能做什么、不能做什么

- 通用表单登录：自动找含密码框的 `<form>`，带上 CSRF 隐藏字段提交，手动跟随重定向，保存 `Set-Cookie`。
- 适合 GitHub 这类服务端渲染的登录页。
- 需要 JS 渲染、滑块/短信验证码、2FA 的站点会明确提示，不会假装登录成功；这类站点请在浏览器里手动完成。
- 只在本机读写：密码 `~/.dsh/dsh-go/auto-login/credentials.json`（600），cookie 在同目录 `cookies/`（600）。

## 文件

| 文件 | 作用 |
|---|---|
| `lib/login.js` | 表单解析、CSRF、重定向、cookie |
| `lib/store.js` | 站点 / 密码 / cookie 的本机存储 |
| `lib/index.js` | 原生面板与动作 |
| `bin/add.mjs` | 终端录入密码 |
