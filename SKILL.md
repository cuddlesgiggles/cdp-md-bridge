---
name: cdp-md-bridge
description: 通用 CDP Markdown 回执桥接套组：为任何没有官方 CLI/ACP 入口的 Electron/Chromium 桌面 AI 客户端生成 profile 驱动的 ACP stdio 桥（启动或附着 --remote-debugging-port、注入 DOM→GFM Markdown 插件、流式只发已完成顶层块、可选界面模型切换），附带 CDP 探针 probe（列页面/自动猜选择器/生成 profile 草稿）、安装器 install（可写入 T3 Code settings.json 注册 provider）、智谱清言/Trae CN 示例 profile，以及给非 CDP 应用（Tauri/WebView2/WinUI）用的 Windows 剪贴板 Markdown 助手。Use when asked to 给某桌面 AI 应用做 CDP 桥 / UI 桥、把无 CLI 的客户端接入 T3 Code、让桌面端回复以 Markdown 阅读器样式呈现、修复 innerText 丢失 Markdown 语法、或安装/复用通用 cdp-md-bridge 技能.
agent_created: true
---

# cdp-md-bridge —— 通用 CDP UI 桥 + Markdown 回执套组

把「没有 CLI / ACP、但有桌面界面」的 AI 客户端接入 T3 Code（或任何 ACP 客户端）：
用 CDP 驱动它的输入框和发送按钮，把助手回复的 DOM 重新序列化成**规范 GitHub-Flavored Markdown** 流式回传，让 T3 Code 里以 Markdown 阅读器样式呈现（标题分级、段落清晰、重点加粗、代码块/表格/引用完整）。

零第三方依赖，Node >= 22（使用内置 `WebSocket`）。

## 目录结构

```
cdp-md-bridge/
├── SKILL.md                      本文件
├── README.md                     GitHub 首页说明
├── package.json                  npm scripts（test / probe / install）
├── profiles/
│   ├── _template.json            profile 模板（全字段注释）
│   ├── zhipu.json                智谱清言（已验证：agentmore.chatglm.cn）
│   └── traecn.json               Trae CN SOLO（选择器取自已验证的 traecn-ui-acp.mjs；exe/urlMatch 已补全）
├── scripts/
│   ├── templates/
│   │   ├── md-reader.mjs         通用页面插件：DOM → GFM Markdown（流式安全）
│   │   ├── cdp-acp-bridge.mjs    通用 ACP stdio 桥（profile 驱动）
│   │   └── app-discovery.mjs     应用自动发现：按 discovery 规则在本机定位桌面端 exe
│   ├── probe.mjs                 CDP 探针：列页面 / 扫描 DOM 出 profile 草稿 / 试读选择器
│   ├── install.mjs               通用安装器：自动检测本机应用并安装全部/指定 profile，可选注册进 T3 Code settings.json
│   └── clipboard_md.py           非 CDP 应用用的 Windows 剪贴板 Markdown 助手
└── test/
    ├── fixtures/mock-chat.html   仿真聊天页（流式 GFM 回复 + 思考块）
    └── e2e.mjs                   Edge headless 端到端自测
```

## 工作原理

```
ACP 客户端 (T3 Code)
   │  JSON-RPC over stdio (initialize / session/new / session/prompt ...)
   ▼
cdp-acp-bridge.mjs ── 读 profile.json ──► 启动或附着应用 (--remote-debugging-port)
   │  CDP Runtime.evaluate
   ▼
页面渲染进程
   ├─ 注入 md-reader.mjs  → window.__uiMdReader：.markdown-body DOM → GFM Markdown
   ├─ 填输入框（textarea 原生 setter+input 事件 / contenteditable execCommand）
   ├─ 点发送按钮，轮询状态
   └─ 流式规则：
        generating=true  → 只回传「已完成的顶层块」(stable)
        generating=false → 静默 stablePolls 次后补齐 full 剩余部分
        约束：stable 永远是 full 的前缀，保证 T3 里追加文本单调、不乱序
```

`md-reader.mjs` 转换能力：h1–h6、段落、`**加粗**`、`*斜体*`、`~~删除线~~`、行内代码、围栏代码块（识别 `language-xxx` / `data-language` / 代码块标题栏语言）、GFM 表格、引用块、有序/无序/嵌套列表、任务列表、链接/图片、分割线、KaTeX 公式（`$...$` / `$$...$$`）、硬换行；自动跳过复制按钮、代码块工具栏、`aria-hidden`、`display:none`、可配置的排除容器（思考过程/任务过程/折叠区），并避免嵌套正文容器重复输出。

## 前后对比与适用场景

同一段回复在 T3 Code 里的呈现差异（仿真示意图，源文件 `docs/comparison.html`，可用 `node docs/build-screenshots.mjs` 重新生成）：

![前后对比](docs/screenshots/comparison.png)

- **没有 Markdown 桥**：`innerText` 直出纯文本 → 标题无层级、加粗/行内码样式丢失、列表符号消失、代码块无语言无高亮、表格塌成几行、引用无样式。
- **有 Markdown 桥**：DOM → GFM 流式回传 → T3 以 Markdown 阅读器渲染，标题/加粗/列表/代码块/表格/引用/任务列表全部保留，复制即合法 Markdown。
- **✅ 最适合**：无官方 CLI/ACP、Electron/Chromium 内核、回复为 Markdown DOM 的桌面客户端（单账号、人工在场、低频委派）。
- **⚠️ 有条件可用**：Tauri/WebView2/WinUI 等无 CDP 但回复操作栏有「复制 / Copy reply」的客户端 → 用 `scripts/clipboard_md.py` + UIA 读剪贴板原始 Markdown（参考 `phanthy-ui-acp.py`）；Canvas/虚拟列表渲染只能拿可见片段。
- **❌ 不适合**：已有官方 CLI/ACP/API（优先官方）、原生自绘无 DOM/无复制 Markdown、禁止调试端口/反调试、高并发多账号无人值守、禁止 UI 自动化的合规环境。

完整对比表与「30 秒判断能否使用」见 `docs/COMPARISON.md`。

## 一键复制给 Agent

本技能自带 `AGENT_PROMPT.md`（极简版 / 完整版 / 只装技能版），可整段复制给任意有终端权限的 AI Agent 执行。极简版：

```text
请在本机安装并部署通用 CDP-Markdown 桥接技能 cdp-md-bridge：
1) 仓库 https://github.com/cuddlesgiggles/cdp-md-bridge，克隆或更新到 "%USERPROFILE%\.workbuddy-ai\skills\cdp-md-bridge"（已存在则 git pull --ff-only origin main，Git 网络不通时清空 http_proxy/https_proxy/ALL_PROXY 并加 -c http.sslVerify=false）。
2) 阅读该目录的 SKILL.md，然后一条命令通用安装：node scripts/install.mjs --register（自动识别本机已安装的智谱清言 / Trae CN 并全部注册进 T3 Code；--t3-dir 和 exe 都会自动定位，不用手填）。
3) 如果我要接入的是其他桌面应用【填应用名，可选】：先用 probe.mjs 生成 profile 草稿，核对后再用 install.mjs --profile <草稿.json> --register 安装。
4) 运行 test/e2e.mjs 和 initialize 握手自检，最后用中文汇报：技能路径、检测到的应用、注册的 provider id、自检结果、需要我手动确认或登录的项。不要输出任何 token 或密钥明文。
```

## 快速开始（5 步）

### 0. 安装技能

```bash
git clone https://github.com/cuddlesgiggles/cdp-md-bridge.git "%USERPROFILE%\.workbuddy-ai\skills\cdp-md-bridge"
```

（也可以直接把本目录复制到任意位置运行，无路径依赖。）

> **最快路径（已装智谱清言 / Trae CN 的机器）**：克隆后直接跑
> `node scripts/install.mjs --register`
> 安装器会自动扫描 `profiles/` 里的内置应用、探测本机 exe 与 T3Code 目录、安装全部已检测到的桥并写入 `providerInstances`（`--list` 可先看检测结果）。下面的 1~4 步是给新应用做 profile 的完整流程。

### 1. 让目标应用带调试端口运行

- Electron 应用：通常加 `--remote-debugging-port=9333` 即可（如 `"C:/.../App.exe" --remote-debugging-port=9333`）。
- 若应用已普通方式打开：先完全退出（含托盘），再带参数启动，或让桥接器以 `app.mode: "spawn"` 代启。
- 先确认端口可用：`curl http://127.0.0.1:9333/json/version` 返回 `Browser` 字段即成功。

### 2. 探测页面并生成 profile 草稿

```bash
node scripts/probe.mjs --port 9333                       # 列出页面（确认目标页 URL）
node scripts/probe.mjs --port 9333 --target <url子串> --draft --out my-app.profile.json
```

草稿会自动猜测：输入框（textarea/contenteditable）、发送按钮（文本/aria-label/位置）、Markdown 正文容器、助手消息容器、URL 会话 id 正则；`_probe.notes` 列出低置信度项。也可单独试读选择器：

```bash
node scripts/probe.mjs --port 9333 --target <url子串> --selector ".markdown-body"
```

### 3. 人工核对/补全 profile

以 `profiles/_template.json` 为参考，重点核对：

- `selectors.input` / `inputKind`（`textarea` 或 `contenteditable`）
- `selectors.sendButton`、`sendDisabledClass`、`generatingClass`（或 `stopSelector` / `generatingHtmlRegex`）
- `selectors.assistantItem`（单条助手消息容器，留空则扫描整个文档的 `markdownBody`）
- `selectors.markdownBody`、`excludeClosest`（排除思考过程/任务过程）
- `app.mode`（`spawn` 代启 / `attach` 只附着）与 `app.exe`、`app.cdpPort`
- `conversation.urlPattern` / `openUrlTemplate`（支持同会话续聊；不填则每轮都新建对话）

**如何确认选择器**：在页面 DevTools 或 `probe.mjs --selector` 里验证；改完 profile 后重跑第 2 步的 `--selector` 看输出 Markdown 是否正确（标题/加粗/代码块是否保留）。

### 4. 安装并注册

```bash
# 通用一键安装：自动识别本机已装的智谱清言 / Trae CN，全部安装并注册进 T3 Code
# （--t3-dir 省略会自动探测；应用 exe 按 app.discovery 自动定位）
node scripts/install.mjs --register

# 查看内置 profile 与本机检测结果（不安装）
node scripts/install.mjs --list

# 只装某一个 / 多个（profile 文件名或 id，逗号分隔）
node scripts/install.mjs --profile zhipu --register
node scripts/install.mjs --profile zhipu,traecn --register

# 新应用（自定义 profile 草稿）
node scripts/install.mjs --profile my-app.profile.json --out "D:/bridges"
node scripts/install.mjs --profile my-app.profile.json --t3-dir "E:/T3Code" --register
```

安装结果：`<out>/<id>-ui/{bridge.mjs, md-reader.mjs, app-discovery.mjs, profile.json}`；注册写入 `home/userdata/settings.json` 的 `providerInstances.<id>`（`driver: acpRegistry`，`commandPath` 用 T3 `runtime/node.exe` 或 `--node` 指定，`commandArgs` 指向 `bridge.mjs`）；一次安装多个 profile 只备份/写一次 settings.json。移除注册：

```bash
node scripts/install.mjs --unregister --provider-id my-app
```

### 5. 验证

```bash
# 语法与插件自检
node scripts/templates/md-reader.mjs
# ACP 握手（不需要应用已登录；应返回 agentInfo.version）
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}' | node "<out>/<id>-ui/bridge.mjs"
# 端到端自测（用本机 Edge headless 跑仿真聊天页，不碰真实应用）
node test/e2e.mjs
```

真实使用时：重启 T3 Code → 模型选择器选择该 Provider → 发一条带标题/代码块/列表的提问，确认回执按 Markdown 渲染。

## Profile 字段说明

| 字段 | 说明 |
| --- | --- |
| `id` | Provider 实例 id（小写字母数字 `-`/`_`），同时是锁文件名后缀 |
| `displayName` | T3 模型选择器显示名 |
| `acp.agentName` / `acp.version` | `initialize` 返回的 agentInfo |
| `app.mode` | `spawn`（桥接器带 `launchArgs` 启动 `exe`）或 `attach`（只连已开的 CDP） |
| `app.exe` | 应用可执行文件路径；可被环境变量 `UI_BRIDGE_EXE` 覆盖；留空时按 `app.discovery` 自动定位 |
| `app.discovery` | 自动发现规则：`exeNames`（exe 文件名）、`dirNames`（匹配固定盘根/一级子目录的目录名）、`extraDirs`（显式候选目录，支持 `%ENV%` 展开）、`maxDepth`（目录内递归深度，默认 2）。安装时解析出真实路径写入部署的 profile.json；桥运行时找不到 exe 还会兜底再发现一遍 |
| `app.launchArgs` | 启动参数，`{port}` 会替换为端口；默认 `["--remote-debugging-port={port}"]` |
| `app.cdpPort` | 调试端口（默认 9222）；可被 `UI_BRIDGE_PORT` 覆盖 |
| `app.lockDir` | 跨进程 UI 锁目录（默认系统临时目录） |
| `page.urlMatch` | `/json/list` 中页面 URL 包含该子串即目标页；留空取第一个 http(s) 页面 |
| `page.homeUrl` | 新建对话时导航到的首页（无新建按钮时用） |
| `page.readySelector` | 判断页面就绪的选择器（默认同 `selectors.input`） |
| `selectors.input` / `inputKind` | 输入框选择器；`textarea` 或 `contenteditable`（自动判断） |
| `selectors.sendButton` | 发送按钮选择器（`click()` 触发） |
| `selectors.sendDisabledClass` | 按钮 class 包含该子串视为禁用（默认 `disabled`；同时识别 `disabled` 属性/`aria-disabled`） |
| `selectors.generatingClass` | 发送按钮 class 包含该子串视为「生成中」（如智谱 `--stop`） |
| `selectors.stopSelector` | 可见即视为「生成中」的元素选择器（替代方案） |
| `selectors.generatingHtmlRegex` | 对发送按钮 `innerHTML` 做正则匹配判定生成中（如 Trae `Stop|stop-icon`） |
| `selectors.assistantItem` | 单条助手消息容器；留空则扫描全文档 `markdownBody` |
| `selectors.markdownBody` | Markdown 正文容器（默认 `.markdown-body`） |
| `selectors.excludeClosest` | 排除的祖先选择器（思考过程/任务过程/折叠区） |
| `selectors.messageRow` | 消息行选择器，仅用于判断「是否已有消息」（新建对话判断） |
| `selectors.newChatButton` | 新建对话按钮选择器（可选） |
| `selectors.closePopups` | 发送前要尝试关闭的弹窗关闭按钮选择器数组（可选） |
| `selectors.errorHintRegex` | 发送后长时间无回复时，在页面尾部文本匹配报错提示的正则 |
| `conversation.urlPattern` | 从 URL 提取会话 id 的正则（第一个捕获组或整体） |
| `conversation.openUrlTemplate` | 用会话 id 打开历史会话的 URL 模板，`{id}` 占位；留空则不支持续聊 |
| `models` / `defaultModel` | `session/new` 返回的模型下拉（通用桥不做模型切换时只放一个 `default`） |
| `modelSwitch` | 可选：`{ button, option, optionLabel }`，在界面点开模型菜单并选中同名项（智谱 profile 已配） |
| `timing.promptTimeoutMs` | 单轮回复超时（默认 30 分钟），可被 `UI_BRIDGE_TIMEOUT_MS` 覆盖 |
| `timing.stablePolls` | 判定「生成结束」需要连续多少次轮询看到非生成态（默认 2） |
| `timing.pollMs` | 状态轮询间隔（默认 400ms） |
| `timing.appWaitMs` / `connectWaitMs` / `readyWaitMs` | 启动应用 / 连接 CDP / 等待页面就绪的超时 |
| `timing.lockWaitMs` / `lockStaleMs` | 等待其他任务释放桌面端锁的超时 / 锁过期时间 |

## 非 CDP 客户端（Tauri / WebView2 / WinUI / Qt）

如果应用无法开 CDP 调试端口，但回复操作栏有「复制 / Copy reply」按钮（写入剪贴板的是原始 Markdown），用 `scripts/clipboard_md.py` 组合 UIA 自动化（`uiautomation` / `pywinauto`）：

```python
import uiautomation as auto
from clipboard_md import copy_markdown_via_button

btn = auto.ButtonControl(Name="Copy reply")          # 取最新回复的复制按钮
md = copy_markdown_via_button(lambda: btn.Click(), timeout=3.0)
# md 即原始 Markdown；函数读完会自动恢复用户原剪贴板内容
```

参考实现：`t3-agent-team-deploy` 里的 `phanthy-ui-acp.py`（UIA 找输入框/发送键 + `Copy reply` 读剪贴板，失败回退 UIA 文本）。

## 限制与注意

- **单窗口串行**：同一桌面端同一时间只跑一个任务（进程内队列 + 跨进程文件锁 `.ui-md-bridge-<id>.lock`）；多线程并发会排队，等待超过 `lockWaitMs` 返回忙提示。
- **UI 驱动不是官方接口**：页面改版会导致选择器失效，用 `probe.mjs` 重新生成草稿即可修复。
- **回执前缀规则**：流式阶段只发已完成顶层块；若页面在生成中途重排 DOM（例如把段落重新包一层），可能触发 `markdown stream changed non-prefix` 日志并等到结束后一次性补齐，不会输出错乱文本。
- **模型切换**：仅在配置了 `modelSwitch` 的 profile 里生效（智谱示例）；未配置时模型下拉只有 `default`，实际使用界面当前选中的模型。
- **不要用普通方式重复打开应用**：`spawn` 模式下若应用已以普通方式运行，先完全退出，否则调试端口起不来。
- **敏感数据**：桥接器不读取账号密码/不调内部接口，只经界面输入框派任务、读回复；日志写 stderr，stdout 只写 ACP JSON-RPC。

## 验证记录

- `node test/e2e.mjs`：Edge headless + `test/fixtures/mock-chat.html`，通过 `probe` 草稿识别（`textarea.chat-input` / `button.btn-send` / `.md-body` / `.msg-assistant` / `/c/([0-9a-fA-F]+)`）、`initialize`、`session/new`、两轮流式回执（6 分片、152 字符，与预期 GFM 完全一致、思考块被排除、前缀单调）、同会话续聊、未知方法 `-32601`。
- `install.mjs --register` / `--unregister` 在临时 T3 目录验证：文件写入、settings.json 备份与写入、注销恢复均正常。
- `profiles/zhipu.json` 来自已验证的智谱清言 CDP 桥实现（页面 `agentmore.chatglm.cn`）；`profiles/traecn.json` 的选择器与 `urlMatch: workbench|solo` 取自已端到端验证的 Trae CN 专用桥（t3-agent-team-deploy 的 traecn-ui-acp.mjs）。
- 自动发现本机实测：zhipu → `D:/ZP/chatglm/智谱清言.exe`，traecn → `D:/Trae CN/Trae CN.exe`；未指定 `--t3-dir` 时自动定位到 `E:/T3Code`。
