# GitHub 仓库检索与加速（github-helper）

FluxDown 插件：关键词搜索 GitHub 仓库，或直接粘贴仓库地址读取全部 Release；源码包与 Release 资产交给 FluxDown 下载时，可按顺序套用多个下载前缀。

- 输入自动分类：`https://github.com/owner/repo`、`git@github.com:owner/repo.git`、`ssh://github.com/owner/repo`、`owner/repo`、带 `.git` / `/tree/<branch>` / `/releases/tag/<tag>` 的地址进入「仓库地址」页；其他文本走「搜索」页。
- 关键词搜索的排序来自 GitHub 搜索 API：最佳匹配、星数、Fork 数、最近更新；API 不支持按下载数排序，插件也不提供该维度。
- 仓库详情只有一张资产表：第一行是类型下拉（分支/标签）+ 版本下拉，表头为文件名/大小/下载数/行操作「下载」；行内容为当前选中标签对应 Release 的资产，末行固定「源码 (zip)」下载当前选中 ref 的 archive。选分支或标签没有对应 Release 时表里只有「源码 (zip)」一行；不再渲染多个 Release 卡片、摘要、分页或「加载更多」。默认有标签时选中最新标签，否则选中默认分支。版本列表来自 `/branches?per_page=100` 与 `/tags?per_page=100`，取不到分支时保留默认分支，没有标签时版本下拉显示「没有标签」并禁用。
- 下载前缀按设置顺序探测，单个前缀超过 5 秒无响应就换下一个；探测只在打开「下载前缀状态」设置页且缓存缺失/设置签名变化时执行，或手动点「立即探测」。启动、搜索页与仓库详情都不会触发探测；URL 改写由 `resolve.js` 完成。默认预置一个 IPv4 前缀 `https://v4.gh-proxy.org`；不需要就删掉或留空（留空即直连 GitHub），想用别的加速器自己一行一个补上。
- 「下载前缀状态」设置页可点「立即探测」，并显示每个前缀的 ok/失败原因/耗时；空前缀列表也会写缓存，记录最近探测时间和设置签名。
- 搜索结果缓存 2 分钟（按关键词/排序/页码），Release 首屏与分支/标签缓存 5 分钟（最多 5 个仓库）；选中的标签在首屏 releases 里找不到时请求 `/repos/{owner}/{repo}/releases/tags/{tag}`，结果按仓库+标签缓存 5 分钟（最多 50 条，404 也缓存为无 Release 且不报错）。搜索结果直接带仓库元数据，进入详情只请求 `/releases`，手输地址才额外请求 `/repos/{owner}/{repo}`。
- 搜索成功后会在同一次后台任务里预取上一页/下一页写入 2 分钟缓存，翻页命中缓存时直接出结果；仓库详情不预取后续 Release 页。
- 事件只同步更新状态并立即重绘，网络请求放到 0 ms 定时器；搜索加载时结果表显示「正在加载第 N 页…」占位行，详情加载与切换标签时显示资产加载占位，按钮同时禁用。
- 请求失败（`status 0`，含 10 秒超时）会立即自动重试一次；搜索错误用「请求失败」callout 展示，耗时只写入 verbose 日志。
- 缓存为空或过期时，`resolve.js` 会按设置顺序最多试前 2 个前缀（`Range: bytes=0-0`），成功即改写并写回缓存，都失败则直连。
- 插件声明 resolver 匹配 `github.com` / `codeload.github.com` / `raw.githubusercontent.com` / `objects.githubusercontent.com` / `gist.githubusercontent.com`，与 GitHub 加速类插件争用同一批 URL，只能启用其中一个。
- 权限为 `tasks`（`flux.tasks.create`）与 `background`（daemon 启动时载入探测缓存；不发起网络探测）。

## 开发模式安装

1. FluxDown → 设置 → 插件 → **从目录安装**（开发模式）。
2. 选择本仓库根目录（`manifest.json` 所在目录），不要选 `dist/`。
3. 安装后在活动栏打开「GitHub 仓库」。修改 `manifest.json`、`main.js` 或 `resolve.js` 后，在插件行点**重新加载**；已打开的视图会结束，需要重新打开。

## 使用

- 「搜索」页输入关键词，回车或点「搜索」；工具条可切换排序，分页条显示页码。
- 「仓库地址」页粘贴地址，或在「搜索」页直接粘贴地址；识别为仓库后自动切到「仓库地址」并读取详情。
- 详情页默认选中最新标签（没有标签时选默认分支）；在表头第一行的两个下拉里切换分支/标签与具体版本。资产表末行固定「源码 (zip)」，「下载」使用当前选中的分支或标签；切换标签且首屏列表找不到时会按标签补查 Release。
- 资产的「下载」把 `browser_download_url` 原样交给 FluxDown，由 resolver 决定是否加前缀；视图不会自己拼前缀。
- 配额耗尽会显示恢复时间并提示填写 token；没有标签或 Release 的仓库仍可用资产表末行「源码 (zip)」下载默认分支。

## 改代码

- `manifest.json`：identity、视图/命令声明、设置项（含 `localizations.en` / `zh`）。
- `main.js`：classic script（不能用 `import` / `export`）。宿主求值一次，顶层通过 `flux.ui.view`、`flux.commands.register` 注册；输入分类函数挂在 `globalThis.classifyGitHubInput`，测试可直接调用。
- `resolve.js`：classic script，挂载 `globalThis.resolve`。读 `prefixes:v1` 缓存；缓存空/过期时最多探测前 2 个前缀并写回；命中下载型路径才改写，其他 GitHub 路径返回 `null`。
- QuickJS 没有 `URL`、`URLSearchParams`、`TextEncoder`、`setTimeout`、`fetch`、`Intl`；网络用 `flux.fetch`，定时器只存在于 `main` 的 `flux.timers`，resolver 沙箱没有定时器。
- `flux.settings` 在 `main` 里是活对象，每次搜索都重新读取，不要缓存。
- 视图节点只使用文档确认的 kind/prop；所有交互节点都有 `key`，`render` 捕获异常后返回错误卡片，不会白屏。

## 测试与打包

需要 Node.js 20+。

```sh
npm test                 # node --test，注入假 flux，不联网
npm run pack             # 生成 dist/github-helper-0.2.0.fxplug（manifest.json / main.js / resolve.js 在包根）
npm run validate         # npx --package fluxdown-plugin-sdk fluxdown-plugin validate .
```

`validate` 读取 `dist/`，所以先跑 `npm run pack`。`dist/` 已在 `.gitignore` 中，不提交。

`scripts/pack.mjs` 只用 Node 内置模块写 zip：固定时间戳与 deflate 参数，产物确定；写完会重新解包校验条目与 CRC。

## 发布

1. 改 `manifest.json` 的 `version`（严格 `MAJOR.MINOR.PATCH`，必须高于已发布版本）。
2. `npm run pack`，得到 `dist/github-helper-<version>.fxplug`。
3. 在 FluxDown 插件索引仓库的 `registry.json` 里登记一次：

   ```json
   { "id": "fluxdown@github-helper", "repo": "<owner>/<repo>", "tags": ["github", "search"] }
   ```

4. 建一个公开 GitHub Release（不是草稿、不是预发布，标记为 Latest），只挂这一个 `.fxplug` 附件。之后每个版本只需发新 Release，索引会按小时自动收录。

上架检查会要求每个设置项的标题、全部选项标签、说明文案都有完整的 `localizations.en` 与 `localizations.zh`，本仓库的 manifest 已满足。
