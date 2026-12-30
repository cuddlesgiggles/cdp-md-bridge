#!/usr/bin/env node
// -----------------------------------------------------------------------------
// 端到端自测：用 Edge headless 打开 mock 聊天页（带流式 Markdown 回复），
// 验证 probe.mjs 的草稿识别，以及 cdp-acp-bridge.mjs 的 ACP 流式 Markdown 回执。
// 运行：node test/e2e.mjs
// -----------------------------------------------------------------------------

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const PROBE = path.join(ROOT, 'scripts', 'probe.mjs');
const BRIDGE = path.join(ROOT, 'scripts', 'templates', 'cdp-acp-bridge.mjs');
const MOCK_HTML = fs.readFileSync(path.join(__dirname, 'fixtures', 'mock-chat.html'), 'utf8');
const CDP_PORT = Number(process.env.E2E_CDP_PORT || 9444);

function findEdge() {
  const cands = [
    process.env.EDGE_PATH,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ].filter(Boolean);
  for (const c of cands) { try { if (fs.statSync(c).isFile()) return c; } catch {} }
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function httpGetJson(url, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let done = false;
    const fin = (v) => { if (!done) { done = true; resolve(v); } };
    try {
      const req = http.get(url, (res) => {
        let s = '';
        res.setEncoding('utf8');
        res.on('data', (d) => { s += d; });
        res.on('end', () => { try { fin(JSON.parse(s)); } catch { fin(null); } });
      });
      req.setTimeout(timeoutMs, () => { try { req.destroy(); } catch {} fin(null); });
      req.on('error', () => fin(null));
    } catch { fin(null); }
  });
}

const EXPECTED = [
  '## 方案总览',
  '',
  '这是**重点**与*补充*，还有 `inline()`。',
  '',
  '- 步骤一',
  '- 步骤二',
  '',
  '> 引用说明',
  '',
  '```python',
  'def hi():',
  '    return "ok"',
  '```',
  '',
  '| 列A | 列B |',
  '| --- | --- |',
  '| 1 | 2 |',
  '',
  '收尾完成，**全部结束**。',
].join('\n');

function assert(cond, msg) {
  if (!cond) throw new Error('ASSERT FAILED: ' + msg);
}

async function main() {
  const edgePath = findEdge();
  if (!edgePath) throw new Error('找不到 msedge.exe，可用环境变量 EDGE_PATH 指定');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdp-md-bridge-e2e-'));
  const edgeProfile = path.join(tmpDir, 'edge-profile');
  fs.mkdirSync(edgeProfile, { recursive: true });

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(MOCK_HTML);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const httpPort = server.address().port;
  const origin = `http://127.0.0.1:${httpPort}`;

  const edge = spawn(edgePath, [
    '--headless=new',
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${edgeProfile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--window-size=1200,900',
    origin + '/c/abc123def456',
  ], { stdio: 'ignore', windowsHide: true });

  const result = { ok: false, steps: [] };
  let bridge = null;
  let stderrBuf = '';
  try {
    // 1) 等待 CDP 页面
    let page = null;
    for (let i = 0; i < 60 && !page; i++) {
      const list = await httpGetJson(`http://127.0.0.1:${CDP_PORT}/json/list`, 1000);
      page = (Array.isArray(list) ? list : []).find((t) => t.type === 'page' && String(t.url).includes(`127.0.0.1:${httpPort}`));
      if (!page) await sleep(300);
    }
    assert(page, 'Edge CDP 页面未就绪');
    result.steps.push('edge-cdp-ready');

    // 2) probe 草稿识别
    const draftPath = path.join(tmpDir, 'draft.json');
    // 用异步 execFile：本进程还托着 mock 页面的 HTTP 服务，不能阻塞事件循环
    await execFileAsync(process.execPath, [PROBE, '--port', String(CDP_PORT), '--target', `127.0.0.1:${httpPort}`, '--draft', '--out', draftPath, '--json'], { timeout: 30000 });
    const draft = JSON.parse(fs.readFileSync(draftPath, 'utf8'));
    assert(draft.selectors.input.includes('.chat-input'), 'probe 输入框选择器: ' + draft.selectors.input);
    assert(draft.selectors.sendButton.includes('.btn-send'), 'probe 发送按钮选择器: ' + draft.selectors.sendButton);
    assert(String(draft.selectors.markdownBody).includes('.md-body'), 'probe markdownBody: ' + draft.selectors.markdownBody);
    assert(String(draft.conversation.urlPattern).includes('/c/'), 'probe urlPattern: ' + draft.conversation.urlPattern);
    result.probeDraft = {
      input: draft.selectors.input,
      sendButton: draft.selectors.sendButton,
      markdownBody: draft.selectors.markdownBody,
      assistantItem: draft.selectors.assistantItem,
      urlPattern: draft.conversation.urlPattern,
      notes: (draft._probe && draft._probe.notes) || [],
    };
    result.steps.push('probe-draft-ok');

    // 3) 生成测试 profile 并启动通用桥（attach 模式）
    const profile = {
      id: 'mockapp',
      displayName: 'Mock Chat',
      app: { mode: 'attach', cdpPort: CDP_PORT, lockDir: tmpDir },
      page: { urlMatch: `127.0.0.1:${httpPort}`, homeUrl: '', readySelector: 'textarea.chat-input' },
      selectors: {
        input: 'textarea.chat-input',
        inputKind: 'textarea',
        sendButton: 'button.btn-send',
        sendDisabledClass: 'disabled',
        generatingClass: 'is-stop',
        assistantItem: '.msg-assistant',
        markdownBody: '.md-body',
        excludeClosest: '.thinking',
        messageRow: '.chat-list > div',
        newChatButton: 'button.new-chat',
        closePopups: [],
      },
      conversation: {
        urlPattern: '/c/([0-9a-fA-F]+)',
        openUrlTemplate: origin + '/c/{id}',
        supportsResume: true,
      },
      models: [{ modelId: 'default', name: 'default', description: '' }],
      defaultModel: 'default',
      timing: { promptTimeoutMs: 30000, connectWaitMs: 8000, readyWaitMs: 8000, pollMs: 120, stablePolls: 2 },
    };
    const profilePath = path.join(tmpDir, 'mockapp.profile.json');
    fs.writeFileSync(profilePath, JSON.stringify(profile, null, 2), 'utf8');

    bridge = spawn(process.execPath, [BRIDGE, '--profile', profilePath], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    bridge.stderr.on('data', (d) => { stderrBuf += d.toString(); });
    let outBuf = '';
    const pending = new Map();
    const updates = [];
    bridge.stdout.on('data', (d) => {
      outBuf += d.toString();
      let idx;
      while ((idx = outBuf.indexOf('\n')) !== -1) {
        const line = outBuf.slice(0, idx).trim();
        outBuf = outBuf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.method === 'session/update') { updates.push(msg.params); continue; }
        if (msg.id !== undefined && pending.has(msg.id)) {
          const p = pending.get(msg.id);
          pending.delete(msg.id);
          p.resolve(msg);
        }
      }
    });
    let nextId = 1;
    function rpc(method, params, timeoutMs = 30000) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`RPC ${method} 超时`)); }, timeoutMs);
        pending.set(id, {
          resolve: (m) => { clearTimeout(timer); resolve(m); },
          reject: (e) => { clearTimeout(timer); reject(e); },
        });
        bridge.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    }

    // 4) initialize
    const init = await rpc('initialize', { protocolVersion: 1, clientCapabilities: {} });
    assert(init.result && init.result.protocolVersion === 1, 'initialize 失败: ' + JSON.stringify(init));
    assert(/Mock Chat/.test(init.result.agentInfo.name), 'agentInfo.name: ' + JSON.stringify(init.result.agentInfo));
    result.agentInfo = init.result.agentInfo;
    result.steps.push('initialize-ok');

    // 5) session/new
    const sn = await rpc('session/new', { cwd: tmpDir, mcpServers: [] });
    assert(sn.result && sn.result.sessionId, 'session/new 失败: ' + JSON.stringify(sn));
    const sid = sn.result.sessionId;
    result.sessionId = sid;
    result.models = (sn.result.models && sn.result.models.availableModels || []).map((m) => m.modelId);
    result.steps.push('session-new-ok');

    // 6) session/prompt（流式 Markdown 回执）
    const promptRes = await rpc('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: '写一个方案' }] }, 30000);
    assert(promptRes.result && promptRes.result.stopReason === 'end_turn', 'prompt 失败: ' + JSON.stringify(promptRes) + ' stderr=' + stderrBuf);
    const chunks = updates
      .filter((u) => u.sessionId === sid && u.update && u.update.sessionUpdate === 'agent_message_chunk' && u.update.content && u.update.content.type === 'text')
      .map((u) => u.update.content.text);
    const finalText = chunks.join('');
    assert(chunks.length >= 3, '流式分片数不足: ' + chunks.length + ' text=' + JSON.stringify(finalText));
    assert(chunks.every((c) => c.length > 0), '存在空分片');
    assert(!finalText.includes('思考过程'), '思考块泄漏进了回执: ' + finalText);
    assert(finalText === EXPECTED, 'Markdown 不一致:\n--- got ---\n' + finalText + '\n--- expected ---\n' + EXPECTED);
    result.firstReply = { chunkCount: chunks.length, chars: finalText.length, preview: finalText.slice(0, 80) };
    result.steps.push('prompt-stream-markdown-ok');

    // 7) 同会话第二轮（续聊，不应新建对话）
    const before = updates.length;
    const promptRes2 = await rpc('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: '再来一次' }] }, 30000);
    assert(promptRes2.result && promptRes2.result.stopReason === 'end_turn', '第二轮 prompt 失败: ' + JSON.stringify(promptRes2));
    const chunks2 = updates.slice(before)
      .filter((u) => u.sessionId === sid && u.update && u.update.sessionUpdate === 'agent_message_chunk' && u.update.content && u.update.content.type === 'text')
      .map((u) => u.update.content.text);
    const final2 = chunks2.join('');
    assert(final2 === EXPECTED, '第二轮 Markdown 不一致:\n--- got ---\n' + final2);
    result.secondReply = { chunkCount: chunks2.length, chars: final2.length };
    result.steps.push('prompt-continue-ok');

    // 8) 未知方法应返回 JSON-RPC 错误
    const bad = await rpc('session/does_not_exist', {});
    assert(bad.error && bad.error.code === -32601, '未知方法未返回 -32601: ' + JSON.stringify(bad));
    result.steps.push('unknown-method-error-ok');

    result.ok = true;
  } catch (e) {
    result.error = (e && e.stack) || String(e);
    result.bridgeStderr = stderrBuf.slice(-3000);
  } finally {
    try { if (bridge) { bridge.stdin.end(); bridge.kill(); } } catch {}
    try { edge.kill(); } catch {}
    try { server.close(); } catch {}
  }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  process.exitCode = result.ok ? 0 : 1;
}

main().catch((e) => {
  process.stderr.write((e && e.stack) || String(e));
  process.stderr.write('\n');
  process.exitCode = 1;
});
