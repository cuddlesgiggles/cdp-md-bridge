# 前后对比与适用场景

> 下面两张图是**仿真渲染示意图**（用 Edge headless 按 T3 Code 深色聊天界面风格绘制，非真实界面截图）：同一段回复内容、同一个模型，唯一区别是桥接器回传给 T3 的文本格式——`innerText` 纯文本 vs `md-reader` 插件输出的 GFM Markdown。

![前后对比（左：无 Markdown 桥；右：有 Markdown 桥）](screenshots/comparison.png)

| 没有 Markdown 桥（innerText 直出） | 有 Markdown 桥（DOM → GFM） |
| --- | --- |
| ![before](screenshots/before.png) | ![after](screenshots/after.png) |

## 前后对比

同一段助手回复（含标题、加粗、有序列表、Java 代码块、引用、表格、任务列表）：

| 维度 | 没有 Markdown 桥（innerText 直出） | 有 Markdown 桥（md-reader 插件） |
| --- | --- | --- |
| 桥接器读取方式 | `element.innerText`，拿到的是一串扁平文本 | 注入页面插件，遍历 DOM 节点按语义序列化为 GFM Markdown |
| T3 收到的内容 | `agent_message_chunk` 纯文本（`text/plain`） | `agent_message_chunk` 规范 Markdown（`text/markdown`） |
| 自然段分隔 | 段落之间没有空行，标题/正文/列表直接连排成一坨文字墙 | 段落间正常空行，结构一目了然 |
| 标题 | 直接黏在正文前后，无层级 | `##` / `###` 分级标题，可扫读 |
| 加粗 / 斜体 / 删除线 | 样式全部丢失 | `**加粗**`、`*斜体*`、`~~删除线~~` 保留 |
| 行内代码 | 与普通文字混在一起 | 反引号包裹、等宽高亮 |
| 列表 | 换行丢失、序号直接接上一句末尾，无缩进 | 有序、无序、嵌套列表、任务列表 `[x]` 完整 |
| 代码块 | 换行缩进压平成一行，无语言标记、无高亮，与上下文黏连 | 围栏代码块 + 语言标签（`java`/`python`/…）+ 高亮 + 复制按钮 |
| 表格 | 单元格全挤进同一行文字流 | GFM 表格，带表头与边框 |
| 引用块 | 与普通正文黏连，没有边界 | `>` 引用样式，注意点一眼可见 |
| 流式体验 | 文本整体抖动、段落边界不稳定 | 生成中只追加「已完成的顶层块」，段落不重排、不乱序 |
| 复制给同事 / 贴回代码库 | 代码缩进与结构要手工修 | 直接复制即合法 Markdown |
| 是否需要改客户端代码 | 不需要（就是原样） | 不需要；只需 profile 选择器 + 注入插件 |
| 代价 | 0 | 依赖页面 DOM；应用改版时需用 `probe.mjs` 重新校准 profile |

## 适用场景

### ✅ 最适合（开箱即用）

- **没有官方 CLI / ACP / API，但有 Electron/Chromium 桌面界面的 AI 客户端**：智谱清言（`profiles/zhipu.json` 已验证）、Trae CN SOLO（`profiles/traecn.json` 示例）、以及各类「桌面版 ChatGPT / 豆包 / 元宝 / 自研 AI 工作台」等。
- **回复本身是 Markdown 渲染的 DOM**（`.markdown-body` / `.markdown-renderer` / ProseMirror 类容器），但界面不提供导出/复制 Markdown 的入口。
- **需要把桌面端回复流式接进 T3 Code / 其他 ACP 客户端**，并且希望保留标题、代码块、表格等结构。
- **单账号、人工在场、低频任务委派**：UI 桥单窗口串行，不并发、不多开。

### ⚠️ 有条件可用

- **Tauri / WebView2 / WinUI / Qt 等无法开 CDP 调试端口的客户端**：
  - 若回复操作栏有「复制 / Copy reply」按钮，用 `scripts/clipboard_md.py` 点击按钮读剪贴板里的原始 Markdown（读完自动恢复原剪贴板），配合 UIA 自动化（`uiautomation` / `pywinauto`）即可；参考 `t3-agent-team-deploy` 的 `phanthy-ui-acp.py`。
  - 若没有复制 Markdown 的入口，只能退回 `innerText` 或 OCR，回执质量无法保证。
- **页面用 Canvas / 虚拟滚动列表渲染**：DOM 里只有可见片段，流式读取可能拿不到完整历史；可尝试只读最后一条回复的可见区域，或改用剪贴板策略。
- **需要切换模型**：通用桥支持可选的 `modelSwitch`（界面点选同名模型，智谱 profile 已配置）；复杂自定义下拉（分组、搜索、开关）需自行补选择器或放弃切换。

### ❌ 不适合

- **已经有官方 CLI / ACP / HTTP API 的 Agent**：优先用官方接口（更稳、更快、可并发），UI 桥只作为兜底。
- **完全自绘的原生 UI，无 DOM、无 CDP、也无「复制 Markdown」按钮**：本套组无法拿到结构化 Markdown。
- **禁止远程调试端口或带反调试保护的应用**：`--remote-debugging-port` 可能被拦截或触发风控，不要绕过。
- **高并发 / 多账号 / 无人值守批处理**：桌面端只有一个窗口，UI 桥只能串行，且需要人工登录态。
- **合规要求禁止 UI 自动化的环境**：不要使用。

## 30 秒判断目标应用能不能用

```bash
# 1) 应用带调试端口启动后，看 CDP 是否可用（返回 Browser 字段即 OK）
curl http://127.0.0.1:9333/json/version

# 2) 列页面，确认目标页 URL
node scripts/probe.mjs --port 9333

# 3) 自动扫描 DOM，出 profile 草稿（看输入框/发送按钮/正文容器/会话 URL 正则）
node scripts/probe.mjs --port 9333 --target <页面URL子串> --draft

# 4) 试读正文选择器，看能否输出规范 GFM Markdown
node scripts/probe.mjs --port 9333 --target <页面URL子串> --selector ".markdown-body"
```

判断标准：

- `curl /json/version` 有 `Browser` → 属于 ✅ 可走 CDP 方案；
- 没有 CDP，但回复区有「复制 / Copy reply」→ 走 ⚠️ 剪贴板方案（`clipboard_md.py`）；
- 两者都没有 → ❌ 本套组不适用。

## 复现截图

`docs/comparison.html` 是示意图源文件，`docs/build-screenshots.mjs` 用本机 Edge headless 重新生成三张 PNG：

```bash
node docs/build-screenshots.mjs
# 输出：docs/screenshots/before.png / after.png / comparison.png
```

改文案或配色只需编辑 `docs/comparison.html` 后重跑即可。
