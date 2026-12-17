# GitHub 仓库检索（fluxdown@git-download）

FluxDown 插件：在活动栏搜索 GitHub 仓库，把默认分支源码包或最新 Release 资产直接交给 FluxDown 下载。

- 搜索走 GitHub REST API，匿名请求每分钟 10 次；可在插件设置里填一个**只读** token 提高配额。
- 源码包下载使用 `https://github.com/<owner>/<repo>/archive/refs/heads/<branch>.zip`，走 `github.com` 域，能被 GitHub 加速类插件命中。
- 插件不声明 resolver，只贡献可移植视图 `search` 与命令 `search`，因此不会抢 `github.com` 的 URL 解析。
- 权限只有 `tasks`（用于 `flux.tasks.create` 添加下载）。

## 开发模式安装

1. FluxDown → 设置 → 插件 → **从目录安装**（开发模式）。
2. 选择本仓库根目录（`manifest.json` 所在目录），不要选 `dist/`。
3. 安装后在活动栏打开「GitHub 仓库」。修改 `manifest.json` 或 `main.js` 后，在插件行点**重新加载**；已打开的视图会结束，需要重新打开。

## 使用

- 输入关键词，回车或点「搜索」；状态行显示总数与页码。
- 结果表每行的「下载源码 zip」把默认分支归档加入下载；「Release 资产」进入详情，列出最新 Release 的文件名、大小、下载数，逐项下载。
- 仓库没有 Release（GitHub 404）只显示提示；配额耗尽会显示恢复时间并提示填写 token。

## 改代码

- `manifest.json`：identity、视图/命令声明、设置项（含 `localizations.en` / `zh`）。
- `main.js`：classic script（不能用 `import` / `export`）。宿主求值一次，顶层通过 `flux.ui.view`、`flux.commands.register` 注册。
- QuickJS 没有 `URL`、`URLSearchParams`、`TextEncoder`、`setTimeout`、`fetch`、`Intl`；网络用 `flux.fetch`，定时器只存在于 `main` 的 `flux.timers`。
- `flux.settings` 在 `main` 里是活对象，每次搜索都重新读取，不要缓存。
- 视图节点只使用文档确认的 kind/prop；所有交互节点都有 `key`，`render` 捕获异常后返回错误卡片，不会白屏。

## 测试与打包

需要 Node.js 20+。

```sh
npm test                 # node --test，注入假 flux，不联网
npm run pack             # 生成 dist/git-download-0.1.0.fxplug（manifest.json 在包根）
npm run validate         # npx --package fluxdown-plugin-sdk fluxdown-plugin validate .
```

`validate` 读取 `dist/`，所以先跑 `npm run pack`。`dist/` 已在 `.gitignore` 中，不提交。

`scripts/pack.mjs` 只用 Node 内置模块写 zip：固定时间戳与 deflate 参数，产物确定；写完会重新解包校验条目与 CRC。

## 发布

1. 改 `manifest.json` 的 `version`（严格 `MAJOR.MINOR.PATCH`，必须高于已发布版本）。
2. `npm run pack`，得到 `dist/git-download-<version>.fxplug`。
3. 在 FluxDown 插件索引仓库的 `registry.json` 里登记一次：

   ```json
   { "id": "fluxdown@git-download", "repo": "<owner>/<repo>", "tags": ["github", "search"] }
   ```

4. 建一个公开 GitHub Release（不是草稿、不是预发布，标记为 Latest），只挂这一个 `.fxplug` 附件。之后每个版本只需发新 Release，索引会按小时自动收录。

上架检查会要求每个设置项的标题、全部选项标签、说明文案都有完整的 `localizations.en` 与 `localizations.zh`，本仓库的 manifest 已满足。
