# 自主执行中的离线浏览器

Actor 在制作时可以随时打开当前草稿，看图、切换视角、点击控件和读回结果，再决定是否还要改。Critic 用相同的工具，页面只从 Controller 为本次候选单独还原的目录读取。Critic 在自己的临时副本里改文件不会改变受审页面。

| 观察 | 谁决定步骤 | 页面来自哪里 | 能说明什么 |
| --- | --- | --- | --- |
| Actor 探索 | Actor | 执行中的私有副本 | 某次修改当时的效果。截图后可以继续改 |
| Critic 复验 | Critic | 本次候选的独立快照 | 受审版本在指定操作下的表现 |
| 固定检查 | 运行前的项目配置 | 同一份独立快照，全新 Chrome | 明确的检查是否通过 |

三者分开归档。探索回执的 `ok` 只表示步骤执行完毕。截图可以确认采集到了画面，无法单独证明模型审阅过图片。应用自行报告的计数或状态仍应与界面、交互和独立证据核对。

## 在运行配置里启用

需要安装本机 Chrome 和可从 Node.js 24 加载的 Playwright 模块。验收环境使用 `playwright-core` 1.56.1。将以下对象放入运行配置的 `browser`，换成本机受信的绝对路径。不要指向候选副本或随项目带来的依赖。

```json
{
  "chrome": "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "playwright": "C:/tools/browser/node_modules/playwright-core"
}
```

视觉任务在任务配置中写 `"visual": true`，同时提供至少含一次 `shot` 的固定检查 `probe`。非视觉任务也可选用固定检查。下方示例可以直接作为 `probe` 的值。它在离线计数器页面点击加号，记录画面，并断言屏幕上的数字确实变为 1。

```json
[
  ["open", "index.html"],
  ["click", "#plus"],
  ["shot", "after-click"],
  ["eval", "document.querySelector('#count')?.innerText === '1'"]
]
```

固定检查第一步必须打开 HTML，最后一步必须是 `eval`，返回布尔值。只有所有步骤完成、没有页面异常、没有被路由拒绝的请求，且最后一步严格返回 `true` 才通过。检查脚本错误、超时和字符串 `"true"` 都无法通过。对于图形界面，优先验证用户操作实际造成的结果，单独检查页面变量不充分。脚本在页面内运行，项目方需要审核断言本身是否有效。

Actor 在视觉任务中要先自行实拍。交付冻结为候选后，Controller 为 Critic 运行固定检查，把本次原始 PNG 随模型请求送入。回执中的文件和摘要必须与所附图片逐一对应。固定检查返回布尔 `false` 会否决放行，即使 Critic 通过也要返工。无法执行或证据不完整时先排查环境，不能据此计入质量返工。

## Agent 如何发起一次探索

工具说明会自动随角色提示词发出。每个请求使用新的英文、数字、短横线和下划线组成的名字，忽略大小写。把 UTF-8 JSON 写入 `.factory/inbox/first.tmp`，完成后在同目录改名为 `first.json`。请求示例如下。

```json
{
  "steps": [
    ["open", "index.html?scene=B"],
    ["ready", "() => document.querySelector('canvas')"],
    ["shot", "before"],
    ["drag", [480, 400], [780, 400], "left"],
    ["eval", "() => document.title"],
    ["shot", "after"]
  ]
}
```

等 `.factory/out/first/result.json` 出现后读取 `data`，按步骤序号对应读回结果。用看图工具打开同目录的 `before.png`、`after.png`。需要重试时换新名字。不得把临时目录里的副本作为独立证明。

| 步骤 | 用法 |
| --- | --- |
| 打开 | `["open","目录/index.html?q=1"]`。从项目根目录写起，不含开头的斜线或点号 |
| 等待 | `["ready","()=>window.ready === true"]` 或 `["wait",200]`。后者的数值单位为毫秒 |
| 读回 | `["eval","document.title"]`，也接受无参数函数和异步函数。返回可序列化为 JSON 的结果 |
| 截图 | `["shot","frame"]`。PNG 画幅为 1440 × 940，同一次请求内不能重名 |
| 鼠标 | `["click","#next"]`、`["mouse",300,400]`、`["move",300,400]`、`["wheel",120]`、`["drag",[100,200],[250,230],"left"]` |
| 键盘、导航 | `["press","Enter"]`、`["back"]`、`["reload"]` |

每次请求新开浏览器，同一请求内的步骤共享页面。请求内每个静态文件首次读取后固定内容，再次打开会复用之前读到的字节。编辑后要重新发请求。浏览器不启动候选提供的 Node 脚本。需要先构建的项目由 Actor 在隔离环境中生成本地可打开的静态入口，供 Critic 验证的产物须进入候选。

## 证据与排查

同一次执行的外部归档中，`preview/first/` 存放探索记录，`probe/` 存放单独的固定检查。每份包含 `request.json`、`result.json` 和实拍 PNG。结果中的 `served` 记录浏览器实际读取的文件及 SHA-256，`screenshots` 记录图片路径和摘要。仅提供的文件会进入清单。由执行记录关联具体尝试和提交，保留退回时的原始证据。

| 现象 | 检查 |
| --- | --- |
| 看不到回执 | 检查文件是否原子改名、请求名是否重复。确认角色尚未结束，检查超时、临时目录和受信归档的可写性 |
| 页面能打开但资源加载失败 | 查看 `errors`、`console`、`denied`、`served`。路径、格式、来源或包大小可能不符合条件 |
| 评审页面与 Actor 截图不同 | 检查修改时间、截图所用资源摘要，确认构建产物和引用路径已纳入候选 |
| 脚本执行超时 | 检查等待条件、角色剩余时间和 `browserReplayTimeoutSeconds`。从启动到完成整次请求共用一个截止时间 |

浏览器用 Chrome 原生沙箱、新配置、离线模式和固定 HTTPS 来源。仅向页面提供授权副本内受支持的非隐藏静态文件，包括 HTML、JS、JSON、CSS、图片、字体和常见媒体及三维格式。允许从页面的 Blob 和内嵌数据加载材质。禁止读取隐藏路径、链接、命名设备和工作区外的文件。过滤网络请求和 WebSocket，拒绝 Service Worker，不开放宿主脚本执行入口。浏览器路由之前已经被页面策略拦截的请求不一定计入 `denied`。离线 HTTPS 验证不能证明双击 `file://` 可用，不能替代独立的真实发行包验收。隔离工作副本也不要放凭据。

复验三维项目时应留一张已知场景、已知镜位的基线图，升级浏览器或加载策略后重拍比较。有些加载器丢失纹理时会继续绘制白色模型，页面仍报告就绪，几何计数也没有变化。因此固定检查遇到页面控制台错误同样停止放行。检查 `console` 中的首条错误，再比对贴图和绘制次数。

## 独立复验

设置两条测试环境变量后运行。环境变量缺失时真实 Chrome 用例会跳过，核对测试结果中的跳过数。

```powershell
$env:FACTORY_TEST_CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
$env:FACTORY_TEST_PLAYWRIGHT = "C:/tools/browser/node_modules/playwright-core"
node --test test/autonomy-browser.test.mjs
```
