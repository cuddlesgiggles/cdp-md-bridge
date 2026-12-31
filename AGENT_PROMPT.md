# 一键复制给 Agent（安装 / 部署提示词）

把下面任意一段复制粘贴给你的 AI 编程 Agent（WorkBuddy、Claude Code、Codex、Cursor Agent 等，需有本机终端/文件读写能力），它就会自己拉取技能、探测应用、生成 profile 并接入 T3 Code。

---

## A. 极简版（推荐：只填应用名）

```text
请在本机安装并部署通用 CDP-Markdown 桥接技能 cdp-md-bridge：
1) 仓库 https://github.com/cuddlesgiggles/cdp-md-bridge，克隆或更新到 "%USERPROFILE%\.workbuddy-ai\skills\cdp-md-bridge"（已存在则 git pull --ff-only origin main，Git 网络不通时清空 http_proxy/https_proxy/ALL_PROXY 并加 -c http.sslVerify=false）。
2) 阅读该目录的 SKILL.md，为我的桌面应用【填应用名，如 智谱清言 / Trae CN】做 CDP 接入。内置 profile（profiles/zhipu.json、profiles/traecn.json）会自动定位应用 exe 和 T3 Code 目录（也可手动指定：CDP 端口【9333】，T3 目录【E:\T3Code】）。
3) 用 install.mjs --profile <profile名> --register 安装并注册进 T3 Code（--t3-dir 可省略，会自动探测 T3Code 目录；应用 exe 也会按 profile 的 app.discovery 自动定位并写入部署的 profile.json）。新应用则先用 probe.mjs 生成 profile 草稿再安装。
4) 运行 test/e2e.mjs 和 initialize 握手自检，最后用中文汇报：技能路径、profile 路径、注册的 provider id、自检结果、需要我手动确认或登录的项。不要输出任何 token 或密钥明文。
```

---

## B. 完整版（Agent 自行探测本机应用，无需填 exe）

```text
【任务】在本机安装并部署通用 CDP-Markdown 桥接技能 cdp-md-bridge，并为指定桌面应用生成 profile、接入 T3 Code。只做安装、探测、配置与自检；不要改动业务项目，不要输出任何 token 或密钥明文。

环境：Windows（PowerShell 或 Git Bash 均可）；Node >= 22；T3 Code 目录默认 E:\T3Code（如不存在请自动探测，例如 F:\T3Code 或 E:\T3Code）。
目标应用：【填应用名，例如 智谱清言 / Trae CN / 某 Electron 应用】；CDP 端口：【9333】；T3 目录：【E:\T3Code】。

请按顺序执行：
1) 安装技能到 %USERPROFILE%\.workbuddy-ai\skills\cdp-md-bridge
   - 不存在：git clone https://github.com/cuddlesgiggles/cdp-md-bridge.git "%USERPROFILE%\.workbuddy-ai\skills\cdp-md-bridge"
   - 已存在：进入目录，若有未提交改动先 git stash push -u -m "pre-sync"；然后
     http_proxy= https_proxy= HTTP_PROXY= HTTPS_PROXY= ALL_PROXY= git -c http.sslVerify=false pull --ff-only origin main
     （若 ff 失败：git fetch origin && git checkout -f -B main origin/main）
   - 记录 git log -1 --oneline。
2) 定位目标应用的可执行文件（exe 完整路径）：
   - 若我没给路径：检查桌面快捷方式/开始菜单/常见安装目录（Program Files、AppData\Local、D:\、E:\），列出候选 exe 让我确认；Electron 应用通常是带 resources\app.asar 的那个 exe。
   - 若应用已以普通方式运行，先请我完全退出（含托盘），再以调试端口启动：
     "<APP_EXE>" --remote-debugging-port=<CDP_PORT>
   - 轮询 http://127.0.0.1:<CDP_PORT>/json/version 直到返回 Browser 字段（最多 40 秒）。
3) 探测页面并生成 profile 草稿：
   node "%USERPROFILE%\.workbuddy-ai\skills\cdp-md-bridge\scripts\probe.mjs" --port <CDP_PORT>
   node "%USERPROFILE%\.workbuddy-ai\skills\cdp-md-bridge\scripts\probe.mjs" --port <CDP_PORT> --target <页面URL子串> --draft --out "%USERPROFILE%\.workbuddy-ai\skills\cdp-md-bridge\profiles\my-app.json"
4) 核对并补全 profile（profiles\my-app.json）：
   - 检查 selectors.input / inputKind / sendButton / sendDisabledClass / generatingClass 或 stopSelector / assistantItem / markdownBody / excludeClosest（思考过程、折叠区等）/ messageRow / newChatButton；
   - 检查 conversation.urlPattern / openUrlTemplate（支持续聊则填）；
   - 设置 app.exe 为 APP_EXE、app.mode 为 "spawn"、app.cdpPort 为 CDP 端口；
   - 用 node ...\scripts\probe.mjs --port <CDP_PORT> --target <子串> --selector "<markdownBody选择器>" 验证能输出规范 GFM Markdown（标题/加粗/列表/代码块/表格/引用）；按 _probe.notes 修正低置信度项。
5) 安装并注册进 T3 Code（会自动备份 settings.json）：
   node "%USERPROFILE%\.workbuddy-ai\skills\cdp-md-bridge\scripts\install.mjs" --profile "%USERPROFILE%\.workbuddy-ai\skills\cdp-md-bridge\profiles\my-app.json" --t3-dir "<T3_DIR>" --register
6) 自检：
   - node "%USERPROFILE%\.workbuddy-ai\skills\cdp-md-bridge\scripts\templates\md-reader.mjs"
   - node --check "<T3_DIR>\bridges\<id>-ui\bridge.mjs"
   - printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}' | node "<T3_DIR>\bridges\<id>-ui\bridge.mjs"（应返回 agentInfo.version）
   - node "%USERPROFILE%\.workbuddy-ai\skills\cdp-md-bridge\test\e2e.mjs"（用 Edge headless 自测，不碰真实应用）
7) 用中文简短汇报：技能 commit、profile 路径、注册的 provider id、自检结果、仍需我手动处理的事项（例如应用登录、重启 T3 Code）。不要输出任何 token 或密钥明文。
```

---

## C. 只装技能（不改任何应用）

```text
请把通用 CDP-Markdown 桥接技能安装到本机：git clone https://github.com/cuddlesgiggles/cdp-md-bridge.git "%USERPROFILE%\.workbuddy-ai\skills\cdp-md-bridge"（已存在则在该目录执行 git pull --ff-only origin main）；装好后运行 node "%USERPROFILE%\.workbuddy-ai\skills\cdp-md-bridge\test\e2e.mjs" 自检，并告诉我 SKILL.md 里「快速开始」的 5 步怎么用。不要改动其他目录。
```

---

## 说明

- 提示词里的 `【...】` 是让你替换的占位符；不替换时 Agent 会向你确认。
- GitHub 的代码块自带复制按钮，直接点右上角复制即可。
- 仓库地址若变化，把 `https://github.com/cuddlesgiggles/cdp-md-bridge.git` 换成新地址即可。
- 目标应用必须能用 `--remote-debugging-port` 打开 CDP（Electron / Chromium 内核）；Tauri/WebView2 等无法开 CDP 的应用请参考 SKILL.md「非 CDP 客户端」一节，使用 `scripts/clipboard_md.py` + UIA。
