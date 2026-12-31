# cdp-md-bridge

> **专为 [T3 Code](https://github.com/pingdotgg/t3code) 打造的桌面 AI 接入桥**：把没有官方 CLI / ACP 的桌面 AI 客户端（智谱清言、Trae CN 等 Electron/Chromium 应用）接入 **T3 Code** 的 `providerInstances`，并以 **Markdown 阅读器样式**呈现回执。

`T3 Code Provider` · `ACP stdio` · `CDP` · `DOM → GFM Markdown` · `零依赖 Node ≥ 22`

通用 **CDP UI 桥 + Markdown 回执** 套组：给任何**没有官方 CLI/ACP 入口**、但有桌面界面的 AI 客户端（Electron / Chromium 内核）生成 ACP stdio 桥，安装器可直接写入 **T3 Code** 的 `settings.json`（`providerInstances`）完成注册；桥把助手回复的 DOM 转成规范 GitHub-Flavored Markdown 流式回传，让 **T3 Code** 以 Markdown 阅读器样式呈现。理论上也可供其他支持自定义 ACP stdio Provider 的客户端使用，但本套组的探针、安装器与配置均以 **T3 Code** 为一等目标。

- 零第三方依赖，Node >= 22（内置 `WebSocket`）
- **profile 驱动**：换应用只改 JSON 选择器，不用改桥代码
- **probe 探针**：连接调试端口，自动猜输入框/发送按钮/正文容器/会话 URL 正则，生成 profile 草稿
- **install 安装器**：一键复制桥文件，并可写入 T3 Code `settings.json` 注册 provider（自动备份）
- **流式安全**：生成中只发「已完成顶层块」，结束时补齐，保证追加文本始终是最终 Markdown 的前缀
- 附带智谱清言已验证 profile、Trae CN 示例 profile，以及给非 CDP 应用（Tauri/WebView2/WinUI）用的 Windows 剪贴板 Markdown 助手

## 前后对比（仿真示意图）

同一段回复内容、同一个模型，唯一区别是桥接器回传给 T3 的格式：左 = `innerText` 纯文本直出；右 = `md-reader` 插件输出的 GFM Markdown（T3 以 Markdown 阅读器渲染）。

![前后对比：无 Markdown 桥 vs 有 Markdown 桥](docs/screenshots/comparison.png)

| 维度 | 没有 Markdown 桥（innerText 直出） | 有 Markdown 桥（DOM → GFM） |
| --- | --- | --- |
| 段落分隔 | 自然段无空行，整段连排成一坨文字墙 | 段落间正常空行、呼吸感清晰 |
| 标题 | 直接黏在正文前后，无层级 | `##` / `###` 分级标题 |
| 加粗/斜体/行内码 | 样式全丢 | `**加粗**`、`*斜体*`、反引号保留 |
| 列表 / 任务列表 | 序号黏着正文、换行与缩进丢失 | 有序/无序/嵌套/`[x]` 完整 |
| 代码块 | 压成一行流水文本，无语言、无高亮 | 围栏代码块 + 语言标签 + 高亮 + 复制按钮 |
| 表格 / 引用 | 单元格挤在一行里，引用无边界 | GFM 表格、`>` 引用样式 |
| 流式体验 | 文本抖动、段落边界不稳 | 只追加已完成顶层块，不重排 |

详细对比表、**适用场景（✅ 最适合 / ⚠️ 有条件可用 / ❌ 不适合）**、30 秒判断方法见 [docs/COMPARISON.md](docs/COMPARISON.md)；示意图源码在 [docs/comparison.html](docs/comparison.html)，可用 `node docs/build-screenshots.mjs` 重新生成。

## 一键复制给 Agent

不想自己敲命令？把下面这段直接复制粘贴给你的 AI 编程 Agent（WorkBuddy / Claude Code / Codex / Cursor 等），它会自己拉取技能、探测应用、生成 profile 并接入 T3 Code：

```text
请在本机安装并部署通用 CDP-Markdown 桥接技能 cdp-md-bridge：
1) 仓库 https://github.com/cuddlesgiggles/cdp-md-bridge，克隆或更新到 "%USERPROFILE%\.workbuddy-ai\skills\cdp-md-bridge"（已存在则 git pull --ff-only origin main，Git 网络不通时清空 http_proxy/https_proxy/ALL_PROXY 并加 -c http.sslVerify=false）。
2) 阅读该目录的 SKILL.md，然后一条命令通用安装：node scripts/install.mjs --register（自动识别本机已安装的智谱清言 / Trae CN 并全部注册进 T3 Code；--t3-dir 和 exe 都会自动定位，不用手填）。
3) 如果我要接入的是其他桌面应用【填应用名，可选】：先用 probe.mjs 生成 profile 草稿，核对后再用 install.mjs --profile <草稿.json> --register 安装。
4) 运行 test/e2e.mjs 和 initialize 握手自检，最后用中文汇报：技能路径、检测到的应用、注册的 provider id、自检结果、需要我手动确认或登录的项。不要输出任何 token 或密钥明文。
```

更多版本（完整版让 Agent 自行探测本机 exe、只装技能版）见 [AGENT_PROMPT.md](AGENT_PROMPT.md)。

## 快速开始

```bash
git clone https://github.com/cuddlesgiggles/cdp-md-bridge.git "%USERPROFILE%\.workbuddy-ai\skills\cdp-md-bridge"
cd "%USERPROFILE%\.workbuddy-ai\skills\cdp-md-bridge"

# 1) 一条命令（通用）：自动识别本机装了哪些支持的应用（智谱清言 / Trae CN），全部安装并注册进 T3 Code
node scripts/install.mjs --register
#    省略 --profile = 自动检测本机已安装应用；省略 --t3-dir = 自动定位 T3Code 目录；应用 exe 自动发现
#    只看检测结果：node scripts/install.mjs --list

# 2) 也可以只装某一个 / 多个
node scripts/install.mjs --profile zhipu --register
node scripts/install.mjs --profile zhipu,traecn --register

# 3) 新应用（不在内置 profile 里）：带调试端口启动 → 探测 → 生成草稿 → 安装
#    App.exe --remote-debugging-port=9333
node scripts/probe.mjs --port 9333 --draft --out my-app.profile.json
node scripts/install.mjs --profile my-app.profile.json --register

# 4) 验证
node scripts/templates/md-reader.mjs
node test/e2e.mjs        # Edge headless 端到端自测，不碰真实应用
```

## 目录

```
profiles/           _template.json（全字段注释）、zhipu.json / traecn.json（均已验证，exe 走 app.discovery 自动定位）
scripts/
  templates/
    md-reader.mjs       通用页面插件：DOM → GFM（标题/加粗/列表/代码块/表格/引用/KaTeX/任务列表）
    cdp-acp-bridge.mjs  通用 ACP stdio 桥（initialize/session/new/prompt/cancel/close）
  probe.mjs             CDP 探针：列页面 / 扫描 DOM 出 profile 草稿 / 试读选择器
  install.mjs           通用安装器：自动检测本机应用，安装全部/指定 profile 并注册 settings.json
  clipboard_md.py       非 CDP 应用：点击 Copy reply 按钮 → 读剪贴板原始 Markdown → 恢复原剪贴板
test/
  fixtures/mock-chat.html   仿真流式聊天页（含思考块、GFM 块）
  e2e.mjs                   Edge headless 端到端自测
```

## Profile 示例（节选）

```json
{
  "id": "zhipu",
  "displayName": "智谱清言 (Zhipu)",
  "app": {
    "mode": "spawn",
    "exe": "",
    "discovery": {
      "exeNames": ["智谱清言.exe", "chatglm.exe"],
      "dirNames": ["chatglm", "ChatGLM", "智谱清言", "ZP"],
      "extraDirs": ["%LOCALAPPDATA%/Programs/chatglm"],
      "maxDepth": 2
    },
    "cdpPort": 9333
  },
  "page": { "urlMatch": "agentmore.chatglm.cn", "readySelector": "textarea.el-textarea__inner" },
  "selectors": {
    "input": "textarea.el-textarea__inner",
    "sendButton": ".send-button",
    "generatingClass": "--stop",
    "assistantItem": ".assistant-message-item",
    "markdownBody": ".markdown-body",
    "excludeClosest": ".is-full-width, [class*=task-process], [class*=think], [class*=reason]"
  },
  "conversation": {
    "urlPattern": "/chat/general/([0-9a-fA-F]+)",
    "openUrlTemplate": "https://agentmore.chatglm.cn/chat/general/{id}"
  },
  "models": [{ "modelId": "GLM-5.3-Flash", "name": "GLM-5.3-Flash" }],
  "defaultModel": "GLM-5.3-Flash"
}
```

完整字段说明见 [SKILL.md](SKILL.md)。

## 非 CDP 应用（Tauri / WebView2 / WinUI / Qt）

如果客户端不能开 CDP，但回复有「复制 / Copy reply」按钮，可用 `scripts/clipboard_md.py` 搭配 UIA 自动化：

```python
import uiautomation as auto
from clipboard_md import copy_markdown_via_button

btn = auto.ButtonControl(Name="Copy reply")
md = copy_markdown_via_button(lambda: btn.Click(), timeout=3.0)  # 自动恢复原剪贴板
```

## 验证

`node test/e2e.mjs` 使用 Edge headless 打开 `test/fixtures/mock-chat.html`，验证：

- `probe.mjs --draft` 正确识别 `textarea.chat-input` / `button.btn-send` / `.md-body` / `.msg-assistant` / `/c/([0-9a-fA-F]+)`
- 通用桥 `initialize` → `session/new` → `session/prompt` 流式输出 6 个分片、152 字符，与预期 GFM 完全一致，思考块被排除
- 同会话第二轮续聊、未知方法返回 `-32601`

## 注意

- 单窗口串行：进程内队列 + 跨进程文件锁；多线程并发会排队。
- 页面改版导致选择器失效时，用 `probe.mjs` 重新生成草稿即可。
- 桥接器只经界面输入框派任务、读回复，不读账号密码、不调内部接口；stdout 只写 ACP JSON-RPC，日志写 stderr。
