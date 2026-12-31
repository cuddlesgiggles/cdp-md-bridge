#!/usr/bin/env node
// -----------------------------------------------------------------------------
// Generic CDP UI bridge <-> ACP v1 stdio bridge (profile-driven, Node >= 22)
// -----------------------------------------------------------------------------
// 适用于任何 Electron / Chromium 内核、没有官方 CLI/ACP 入口、但可以用
// `--remote-debugging-port` 打开调试端口的桌面 AI 客户端：
//   1. 启动（或附着）桌面端并连接 CDP；
//   2. 注入 md-reader 页面插件，把回复 DOM 序列化为规范 GitHub-Flavored Markdown；
//   3. 通过页面输入框填 prompt、点发送，轮询最后一条助手消息；
//   4. 流式阶段只回传已完成的 Markdown 顶层块（保证 T3 里追加文本始终是最终结果前缀），
//      生成结束后补齐剩余块；
//   5. ACP 方法：initialize / session/new / session/set_model / session/set_config_option /
//      session/prompt / session/cancel / session/close / session/delete。
//
// 运行：node cdp-acp-bridge.mjs [--profile profile.json]
// 或环境变量：UI_BRIDGE_PROFILE / UI_BRIDGE_PORT / UI_BRIDGE_EXE / UI_BRIDGE_TIMEOUT_MS
// stdout 只写 ACP JSON-RPC；日志一律写 stderr。
// -----------------------------------------------------------------------------

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createPagePluginSource } from './md-reader.mjs';
import { resolveAppExe } from './app-discovery.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ---------------- Profile loading ----------------
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--profile' && argv[i + 1]) out.profile = argv[++i];
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

function normalizeProfile(raw) {
  const app = raw.app || {};
  const page = raw.page || {};
  const sel = raw.selectors || {};
  const conv = raw.conversation || {};
  const timing = raw.timing || {};
  const id = String(raw.id || 'ui-app').toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
  const port = Number(process.env.UI_BRIDGE_PORT || app.cdpPort || 9222);
  const exe = process.env.UI_BRIDGE_EXE || app.exe || '';
  const models = (Array.isArray(raw.models) ? raw.models : [])
    .map((m) => (typeof m === 'string' ? { modelId: m, name: m } : m))
    .filter((m) => m && m.modelId)
    .map((m) => ({ modelId: String(m.modelId), name: String(m.name || m.modelId), description: String(m.description || '') }));
  const defaultModel = String(raw.defaultModel || (models[0] && models[0].modelId) || 'default');
  if (!models.length) models.push({ modelId: defaultModel, name: defaultModel, description: '' });
  const launchArgs = Array.isArray(app.launchArgs) && app.launchArgs.length
    ? app.launchArgs
    : ['--remote-debugging-port={port}'];
  const inputSel = sel.input || 'textarea';
  const inputKind = sel.inputKind || (/contenteditable/i.test(inputSel) ? 'contenteditable' : 'textarea');
  const openUrlTemplate = String(conv.openUrlTemplate || '');
  return {
    id,
    displayName: String(raw.displayName || raw.id || 'UI App'),
    readerName: String(raw.readerName || '__uiMdReader'),
    logPrefix: String(raw.logPrefix || `[${id}-ui-acp]`),
    acp: {
      agentName: String((raw.acp && raw.acp.agentName) || `${raw.displayName || id} (via CDP UI bridge)`),
      version: String((raw.acp && raw.acp.version) || '1.0.0'),
    },
    app: {
      mode: app.mode === 'attach' ? 'attach' : 'spawn',
      exe,
      discovery: app.discovery && typeof app.discovery === 'object' ? app.discovery : null,
      launchArgs: launchArgs.map((a) => String(a).replace('{port}', String(port))),
      cdpHost: String(app.cdpHost || '127.0.0.1'),
      cdpPort: port,
      lockDir: String(app.lockDir || ''),
      cleanEnvPattern: String(app.cleanEnvPattern || '^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS|CODEBUDDY_|VSCODE_|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|http_proxy|https_proxy|all_proxy)$'),
    },
    page: {
      urlMatch: String(page.urlMatch || ''),
      homeUrl: String(page.homeUrl || ''),
      readySelector: String(page.readySelector || inputSel),
    },
    selectors: {
      input: inputSel,
      inputKind,
      sendButton: String(sel.sendButton || 'button[type="submit"]'),
      sendDisabledClass: String(sel.sendDisabledClass || 'disabled'),
      generatingClass: String(sel.generatingClass || ''),
      stopSelector: String(sel.stopSelector || ''),
      generatingHtmlRegex: String(sel.generatingHtmlRegex || ''),
      assistantItem: String(sel.assistantItem || ''),
      markdownBody: String(sel.markdownBody || '.markdown-body'),
      excludeClosest: String(sel.excludeClosest || ''),
      messageRow: String(sel.messageRow || ''),
      newChatButton: String(sel.newChatButton || ''),
      closePopups: Array.isArray(sel.closePopups) ? sel.closePopups.filter(Boolean).map(String) : [],
      errorHintRegex: String(sel.errorHintRegex || '额度|积分不足|未登录|登录|验证|频繁|上限|limit|quota|login|sign in|verify|rate'),
    },
    conversation: {
      urlPattern: String(conv.urlPattern || ''),
      openUrlTemplate,
      supportsResume: Boolean(openUrlTemplate),
    },
    models,
    defaultModel,
    modelSwitch: raw.modelSwitch && raw.modelSwitch.button && raw.modelSwitch.option
      ? {
          button: String(raw.modelSwitch.button),
          option: String(raw.modelSwitch.option),
          optionLabel: String(raw.modelSwitch.optionLabel || ''),
        }
      : null,
    timing: {
      promptTimeoutMs: Number(process.env.UI_BRIDGE_TIMEOUT_MS || timing.promptTimeoutMs || 30 * 60 * 1000),
      appWaitMs: Number(timing.appWaitMs || 40000),
      connectWaitMs: Number(timing.connectWaitMs || 30000),
      readyWaitMs: Number(timing.readyWaitMs || 25000),
      pollMs: Number(timing.pollMs || 400),
      stablePolls: Math.max(1, Number(timing.stablePolls || 2)),
      lockWaitMs: Number(timing.lockWaitMs || 15 * 60 * 1000),
      lockStaleMs: Number(timing.lockStaleMs || 10 * 60 * 1000),
    },
  };
}

function loadProfile() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write('Usage: node cdp-acp-bridge.mjs [--profile profile.json]\nEnv: UI_BRIDGE_PROFILE, UI_BRIDGE_PORT, UI_BRIDGE_EXE, UI_BRIDGE_TIMEOUT_MS\n');
    process.exit(0);
  }
  let profilePath = process.env.UI_BRIDGE_PROFILE || args.profile || '';
  if (!profilePath) profilePath = path.join(__dirname, 'profile.json');
  if (!fs.existsSync(profilePath)) {
    throw new Error(`找不到 profile 文件：${profilePath}（可用 --profile 或环境变量 UI_BRIDGE_PROFILE 指定）`);
  }
  const raw = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
  return { profile: normalizeProfile(raw), profilePath };
}

let PROFILE;
try {
  PROFILE = loadProfile().profile;
} catch (e) {
  process.stderr.write('[ui-md-bridge] ' + (e && e.message ? e.message : String(e)) + '\n');
  process.exit(1);
}

const P = PROFILE;
const CDP_HOST = P.app.cdpHost;
const CDP_PORT = P.app.cdpPort;
const LOCK_PATH = path.join(P.app.lockDir || os.tmpdir(), `.ui-md-bridge-${P.id}.lock`);

function logErr(...args) {
  try { process.stderr.write(P.logPrefix + ' ' + args.map(String).join(' ') + '\n'); } catch {}
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------- ACP plumbing ----------------
function writeMsg(obj) {
  try { process.stdout.write(JSON.stringify(obj) + '\n'); } catch {}
}
function reply(id, result) { writeMsg({ jsonrpc: '2.0', id, result }); }
function replyError(id, code, message) { writeMsg({ jsonrpc: '2.0', id, error: { code, message } }); }
function notifySessionUpdate(sessionId, update) {
  writeMsg({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
}
function sendTextChunk(sessionId, text) {
  if (!text) return;
  notifySessionUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
}
function extractPromptText(prompt) {
  if (!Array.isArray(prompt)) return String(prompt ?? '');
  const parts = [];
  for (const block of prompt) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    else if (block && block.type === 'resource' && block.resource && block.resource.text) parts.push(block.resource.text);
  }
  return parts.join('\n\n').trim();
}

// ---------------- HTTP / CDP helpers ----------------
function httpGetJson(url, timeoutMs = 2000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    try {
      const req = http.get(url, (res) => {
        let s = '';
        res.setEncoding('utf8');
        res.on('data', (d) => { s += d; });
        res.on('end', () => { try { finish(JSON.parse(s)); } catch { finish(null); } });
      });
      req.setTimeout(timeoutMs, () => { try { req.destroy(); } catch {} finish(null); });
      req.on('error', () => finish(null));
    } catch { finish(null); }
  });
}

async function cdpAlive() {
  const v = await httpGetJson(`http://${CDP_HOST}:${CDP_PORT}/json/version`, 1500);
  return Boolean(v && v.Browser);
}

async function findAgentTarget() {
  const list = await httpGetJson(`http://${CDP_HOST}:${CDP_PORT}/json/list`, 3000);
  if (!Array.isArray(list)) return null;
  const pages = list.filter((t) => t && t.type === 'page' && typeof t.url === 'string');
  if (P.page.urlMatch) {
    const hit = pages.find((t) => t.url.includes(P.page.urlMatch));
    if (hit) return hit;
  }
  return pages.find((t) => /^https?:/i.test(t.url)) || pages[0] || null;
}

function cleanLaunchEnv() {
  const env = { ...process.env };
  let re = null;
  try { re = new RegExp(P.app.cleanEnvPattern, 'i'); } catch {}
  if (re) {
    for (const k of Object.keys(env)) if (re.test(k)) delete env[k];
  }
  return env;
}

function isExeFile(p) {
  try { return Boolean(p) && fs.statSync(p).isFile(); } catch { return false; }
}

// 确保桌面端以调试端口运行
async function ensureApp() {
  if (await cdpAlive()) return;
  if (P.app.mode === 'attach') {
    throw new Error(`无法连接 ${P.displayName} 的调试端口（${CDP_HOST}:${CDP_PORT}）。profile 为 attach 模式，请先手动以调试端口启动该应用。`);
  }
  if (!isExeFile(P.app.exe)) {
    // 自动发现：按 profile 的 app.discovery 规则在本机找 exe（换电脑无需改 profile）
    const found = resolveAppExe({ exe: P.app.exe, discovery: P.app.discovery, log: (...a) => logErr(...a) });
    if (found) {
      logErr(`[discovery] 已定位 ${P.displayName}：${found}`);
      P.app.exe = found;
    }
  }
  if (!isExeFile(P.app.exe)) {
    const hint = P.app.discovery
      ? `自动发现也未找到（discovery.exeNames=[${(P.app.discovery.exeNames || []).join(', ')}]）。请确认应用已安装，或设置环境变量 UI_BRIDGE_EXE 指定 exe 路径。`
      : `请编辑 profile.json 的 app.exe，或在 app.discovery 中配置发现规则，或设置环境变量 UI_BRIDGE_EXE。`;
    throw new Error(`未找到 ${P.displayName} 可执行文件：${P.app.exe || '(未配置 app.exe)'}。${hint}`);
  }
  logErr(`launching ${P.displayName} with CDP port ${CDP_PORT} ...`);
  try {
    const child = spawn(P.app.exe, P.app.launchArgs, {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
      env: cleanLaunchEnv(),
    });
    child.unref();
  } catch (e) {
    logErr('spawn failed:', e && e.message ? e.message : String(e));
  }
  const deadline = Date.now() + P.timing.appWaitMs;
  while (Date.now() < deadline) {
    await sleep(1200);
    if (await cdpAlive()) return;
  }
  throw new Error(
    `无法连接 ${P.displayName} 调试端口（${CDP_HOST}:${CDP_PORT}）。` +
    `若 ${P.displayName} 已在运行（普通方式启动），请先完全退出它，然后重试——桥接器会自动以调试端口重新启动。`
  );
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 0;
    this.pending = new Map();
    this.closed = false;
  }
  async connect() {
    await new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => {
        if (!settled) { settled = true; try { ws.close(); } catch {} reject(new Error('CDP 连接超时')); }
      }, 10000);
      ws.onopen = () => { if (!settled) { settled = true; clearTimeout(timer); resolve(); } };
      ws.onerror = () => { if (!settled) { settled = true; clearTimeout(timer); reject(new Error('CDP 连接失败')); } };
      ws.onclose = () => {
        this.closed = true;
        for (const p of this.pending.values()) p.reject(new Error('CDP 连接已断开'));
        this.pending.clear();
      };
      ws.onmessage = (ev) => {
        let m;
        try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
        if (m.id !== undefined && this.pending.has(m.id)) {
          const p = this.pending.get(m.id);
          this.pending.delete(m.id);
          if (m.error) p.reject(new Error(m.error.message || JSON.stringify(m.error)));
          else p.resolve(m.result);
        }
      };
    });
  }
  send(method, params = {}, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.closed) { reject(new Error('CDP 未连接')); return; }
      const id = ++this.nextId;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP ${method} 超时`)); }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      try { this.ws.send(JSON.stringify({ id, method, params })); }
      catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e); }
    });
  }
  async evalJs(expression, timeoutMs = 20000) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, timeoutMs);
    if (r && r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error('页面脚本异常: ' + String((d.exception && d.exception.description) || d.text || JSON.stringify(d)).slice(0, 300));
    }
    return r && r.result ? r.result.value : undefined;
  }
  close() { try { if (this.ws) this.ws.close(); } catch {} this.closed = true; }
}

const PLUGIN_SOURCE = createPagePluginSource({
  readerName: P.readerName,
  assistantItem: P.selectors.assistantItem,
  markdownBody: P.selectors.markdownBody,
  excludeClosest: P.selectors.excludeClosest,
});

let cdpClient = null;
async function ensureConnected() {
  if (cdpClient && !cdpClient.closed && cdpClient.ws && cdpClient.ws.readyState === 1) return cdpClient;
  await ensureApp();
  let target = null;
  const deadline = Date.now() + P.timing.connectWaitMs;
  while (Date.now() < deadline) {
    target = await findAgentTarget();
    if (target && target.webSocketDebuggerUrl) break;
    await sleep(800);
  }
  if (!target) throw new Error(`${P.displayName} 页面未就绪（未找到匹配 ${P.page.urlMatch || 'http(s)'} 的页面），请确认应用已打开。`);
  const c = new CdpClient(target.webSocketDebuggerUrl);
  await c.connect();
  cdpClient = c;
  const readyDeadline = Date.now() + P.timing.readyWaitMs;
  let ready = false;
  while (Date.now() < readyDeadline) {
    try {
      const ok = await c.evalJs(`document.readyState === 'complete' && !!document.querySelector(${JSON.stringify(P.page.readySelector)})`);
      if (ok) { ready = true; break; }
    } catch {}
    await sleep(600);
  }
  if (ready) {
    try {
      await c.evalJs(PLUGIN_SOURCE, 8000);
    } catch (e) {
      logErr('md reader plugin install failed:', e && e.message ? e.message : String(e));
    }
    return c;
  }
  let hasInput = false;
  try { hasInput = await c.evalJs(`!!document.querySelector(${JSON.stringify(P.selectors.input)})`); } catch {}
  if (!hasInput) {
    c.close();
    cdpClient = null;
    throw new Error(`${P.displayName} 未就绪或未登录：找不到输入框（${P.selectors.input}）。请先打开应用并完成登录后重试。`);
  }
  return c;
}

async function ev(expr, timeoutMs) {
  let c = await ensureConnected();
  try {
    return await c.evalJs(expr, timeoutMs);
  } catch (e) {
    const m = String(e && e.message ? e.message : e);
    if (/CDP 未连接|连接已断开/.test(m)) {
      cdpClient = null;
      c = await ensureConnected();
      return c.evalJs(expr, timeoutMs);
    }
    throw e;
  }
}

// ---------------- Page scripts (evaluated inside the renderer) ----------------
const SEL_CFG = {
  input: P.selectors.input,
  inputKind: P.selectors.inputKind,
  sendButton: P.selectors.sendButton,
  sendDisabledClass: P.selectors.sendDisabledClass,
  generatingClass: P.selectors.generatingClass,
  stopSelector: P.selectors.stopSelector,
  generatingHtmlRegex: P.selectors.generatingHtmlRegex,
  assistantItem: P.selectors.assistantItem,
  markdownBody: P.selectors.markdownBody,
  excludeClosest: P.selectors.excludeClosest,
  messageRow: P.selectors.messageRow,
  newChatButton: P.selectors.newChatButton,
  closePopups: P.selectors.closePopups,
  errorHintRegex: P.selectors.errorHintRegex,
  readerName: P.readerName,
  urlPattern: P.conversation.urlPattern,
  homeUrl: P.page.homeUrl,
};

const JS = {
  state: `(() => {
    const S = ${JSON.stringify(SEL_CFG)};
    const q = (s) => (s ? document.querySelector(s) : null);
    const cls = (el) => {
      if (!el) return '';
      const c = el.className;
      if (c && typeof c === 'object' && typeof c.baseVal === 'string') return c.baseVal;
      return String(c || '');
    };
    const input = q(S.input);
    const send = q(S.sendButton);
    let generating = false;
    if (S.generatingClass && send && cls(send).includes(S.generatingClass)) generating = true;
    if (!generating && S.stopSelector) {
      const st = q(S.stopSelector);
      if (st && (st.offsetWidth || st.offsetHeight)) generating = true;
    }
    if (!generating && S.generatingHtmlRegex && send) {
      try { generating = new RegExp(S.generatingHtmlRegex, 'i').test(String(send.innerHTML || '')); } catch {}
    }
    let items = [];
    if (S.assistantItem) { try { items = [...document.querySelectorAll(S.assistantItem)]; } catch {} }
    const last = items.length ? items[items.length - 1] : null;
    const reader = window[S.readerName];
    let lastText = '';
    let lastTextStable = '';
    if (last && reader && typeof reader.extractStableFromAssistantItem === 'function') {
      const r = reader.extractStableFromAssistantItem(last, generating);
      lastText = r.full || '';
      lastTextStable = r.stable || '';
    } else if (reader && typeof reader.extractStableFromDocument === 'function') {
      const r = reader.extractStableFromDocument(generating);
      lastText = r.full || '';
      lastTextStable = r.stable || '';
    } else if (last) {
      let mds = [];
      try {
        mds = [...last.querySelectorAll(S.markdownBody)].filter((m) => !S.excludeClosest || !(m.closest && m.closest(S.excludeClosest)));
      } catch {}
      lastText = mds.length ? mds.map((e) => e.innerText || '').join('\\n').trim() : String(last.innerText || '').trim();
      lastTextStable = generating ? '' : lastText;
    } else if (reader && typeof reader.extractFromDocument === 'function') {
      lastText = reader.extractFromDocument() || '';
      lastTextStable = generating ? '' : lastText;
    }
    let convId = '';
    if (S.urlPattern) {
      try {
        const m = location.href.match(new RegExp(S.urlPattern));
        convId = (m && (m[1] || m[0])) || '';
      } catch {}
    }
    let assistantCount = items.length;
    if (!S.assistantItem) {
      try { assistantCount = document.querySelectorAll(S.markdownBody).length; } catch {}
    }
    const rows = S.messageRow ? document.querySelectorAll(S.messageRow).length : assistantCount;
    return {
      url: location.href,
      path: location.pathname,
      ready: document.readyState,
      hasInput: !!input,
      rows,
      assistantCount,
      generating,
      sendExists: !!send,
      sendDisabled: !!(send && (send.disabled || send.getAttribute('aria-disabled') === 'true' || (S.sendDisabledClass && cls(send).includes(S.sendDisabledClass)))),
      convId,
      lastText,
      lastTextStable,
      mdPlugin: !!reader,
      bodyTail: ((document.body && document.body.innerText) || '').slice(-1200),
    };
  })()`,

  closePopups: `(() => {
    const S = ${JSON.stringify(SEL_CFG)};
    let n = 0;
    for (const sel of (S.closePopups || [])) {
      try {
        for (const b of document.querySelectorAll(sel)) {
          if (b && (b.offsetWidth || b.offsetHeight)) { b.click(); n++; }
        }
      } catch {}
    }
    return n;
  })()`,

  newConversation: `(() => {
    const S = ${JSON.stringify(SEL_CFG)};
    if (S.newChatButton) {
      try {
        const els = [...document.querySelectorAll(S.newChatButton)].filter((e) => e.offsetWidth || e.offsetHeight);
        if (els.length) { els[0].click(); return 'clicked'; }
      } catch {}
    }
    if (S.homeUrl) { location.href = S.homeUrl; return 'navigated'; }
    return 'not-found';
  })()`,

  setPrompt: (text) => `(() => {
    const S = ${JSON.stringify(SEL_CFG)};
    const TEXT = ${JSON.stringify(text)};
    const el = document.querySelector(S.input);
    if (!el) return { ok: false, error: 'no-input' };
    const isEditable = S.inputKind === 'contenteditable' || el.isContentEditable === true;
    if (isEditable) {
      el.focus();
      try { document.execCommand('selectAll', false, null); document.execCommand('delete', false, null); } catch {}
      let inserted = false;
      try { inserted = document.execCommand('insertText', false, TEXT); } catch {}
      if (!inserted || !String(el.innerText || el.textContent || '').trim()) {
        el.innerText = TEXT;
      }
      try { el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: TEXT })); }
      catch { el.dispatchEvent(new Event('input', { bubbles: true })); }
      return { ok: true, len: String(el.innerText || el.textContent || '').length };
    }
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    let setter = null;
    try { setter = Object.getOwnPropertyDescriptor(proto, 'value').set; } catch {}
    if (setter) setter.call(el, TEXT); else el.value = TEXT;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, len: String(el.value || '').length };
  })()`,

  clickSend: `(() => {
    const S = ${JSON.stringify(SEL_CFG)};
    const cls = (el) => (el ? String(el.className || '') : '');
    const b = document.querySelector(S.sendButton);
    if (!b) return 'no-send-button';
    if (b.disabled || b.getAttribute('aria-disabled') === 'true' || (S.sendDisabledClass && cls(b).includes(S.sendDisabledClass))) return 'disabled';
    b.click();
    return 'clicked';
  })()`,

  clickStop: `(() => {
    const S = ${JSON.stringify(SEL_CFG)};
    const cls = (el) => (el ? String(el.className || '') : '');
    if (S.stopSelector) {
      const st = document.querySelector(S.stopSelector);
      if (st && (st.offsetWidth || st.offsetHeight)) { st.click(); return 'clicked'; }
    }
    const b = document.querySelector(S.sendButton);
    if (!b) return 'no-stop';
    let isGen = false;
    if (S.generatingClass && cls(b).includes(S.generatingClass)) isGen = true;
    if (!isGen && S.generatingHtmlRegex) { try { isGen = new RegExp(S.generatingHtmlRegex, 'i').test(String(b.innerHTML || '')); } catch {} }
    if (isGen) { b.click(); return 'clicked'; }
    return 'no-stop';
  })()`,
};

const openConversationJs = (convId) => `(() => {
  const tpl = ${JSON.stringify(P.conversation.openUrlTemplate)};
  if (!tpl) return 'unsupported';
  const url = tpl.replace('{id}', encodeURIComponent(${JSON.stringify(convId)}));
  if (location.href === url) return 'same';
  location.href = url;
  return 'navigated';
})()`;

async function getState() {
  const st = await ev(JS.state);
  if (st && st.mdPlugin !== true) {
    // 页面刷新/跳转后插件丢失时惰性重装，下一轮轮询生效
    try { await ev(PLUGIN_SOURCE, 8000); } catch {}
  }
  return st;
}

async function waitFor(predicate, timeoutMs, intervalMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const st = await getState();
      if (predicate(st)) return st;
    } catch {}
    await sleep(intervalMs);
  }
  return null;
}

async function ensureNewConversation() {
  const st0 = await getState();
  if (st0.rows === 0 && !st0.convId && st0.hasInput) return true;
  const res = await ev(JS.newConversation).catch(() => 'not-found');
  if (res !== 'not-found') {
    const st = await waitFor((s) => s.hasInput && s.rows === 0 && !s.convId, 12000);
    if (st) return true;
  }
  if (P.page.homeUrl) {
    await ev(`location.href = ${JSON.stringify(P.page.homeUrl)}`).catch(() => {});
    const st2 = await waitFor((s) => s.hasInput && s.rows === 0, 12000);
    return Boolean(st2);
  }
  return Boolean(await waitFor((s) => s.hasInput && s.rows === 0, 6000));
}

async function openConversation(convId) {
  const st0 = await getState();
  if (st0.convId === convId && st0.hasInput) return true;
  if (!P.conversation.openUrlTemplate) return false;
  await ev(openConversationJs(convId));
  const st = await waitFor((s) => s.hasInput && s.convId === convId, 25000);
  if (st) return true;
  const cur = await getState().catch(() => null);
  if (cur && cur.convId !== convId) return false; // 对话已被删除/失效
  return Boolean(cur && cur.hasInput && cur.convId === convId);
}

// ---------------- Cross-process UI lock (single desktop window) ----------------
let lockHeld = false;
let lockWarned = false;
async function acquireFileLock() {
  if (lockHeld) return true;
  const deadline = Date.now() + P.timing.lockWaitMs;
  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(LOCK_PATH, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), profile: P.id }));
      fs.closeSync(fd);
      lockHeld = true;
      return true;
    } catch (e) {
      if (e && e.code !== 'EEXIST') return false;
      try {
        const st = fs.statSync(LOCK_PATH);
        if (Date.now() - st.mtimeMs > P.timing.lockStaleMs) { fs.rmSync(LOCK_PATH, { force: true }); continue; }
        if (!lockWarned) { lockWarned = true; logErr(`等待其他任务释放桌面端锁：${LOCK_PATH}`); }
      } catch {}
      await sleep(700);
    }
  }
  return false;
}
function releaseFileLock() {
  if (!lockHeld) return;
  try { fs.rmSync(LOCK_PATH, { force: true }); } catch {}
  lockHeld = false;
}

// ---------------- Prompt execution ----------------
const sessions = new Map();
let uiQueue = Promise.resolve();
function withUiQueue(fn) {
  const run = uiQueue.then(fn, fn);
  uiQueue = run.then(() => {}, () => {});
  return run;
}

// ---------------- 可选：界面模型切换（profile.modelSwitch） ----------------
async function ensureModel(want) {
  const ms = P.modelSwitch;
  if (!ms || !want || want === 'default') return false;
  try {
    const cur = await ev(`(() => { const b = document.querySelector(${JSON.stringify(ms.button)}); return b ? String(b.innerText || '').replace(/\\n/g, ' ') : ''; })()`);
    if (String(cur || '').includes(want)) return true;
    const opened = await ev(`(() => { const b = document.querySelector(${JSON.stringify(ms.button)}); if (!b) return false; b.click(); return true; })()`);
    if (!opened) { logErr('model switch: no model button'); return false; }
    await sleep(500);
    const r = await ev(`(() => {
      const rows = [...document.querySelectorAll(${JSON.stringify(ms.option)})];
      const label = ${JSON.stringify(ms.optionLabel || '')};
      const want = ${JSON.stringify(want)};
      const textOf = (row) => { const el = label ? row.querySelector(label) : row; return el ? String(el.textContent || '').trim() : ''; };
      const hit = rows.find((row) => { const t = textOf(row); return t === want || t.startsWith(want + ' ') || t.startsWith(want + '('); });
      if (!hit) return { ok: false, found: rows.map(textOf) };
      hit.click();
      return { ok: true };
    })()`);
    if (!r || !r.ok) {
      logErr('model switch: option not found', JSON.stringify(r && r.found));
      await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`).catch(() => {});
      return false;
    }
    await sleep(400);
    const after = await ev(`(() => { const b = document.querySelector(${JSON.stringify(ms.button)}); return b ? String(b.innerText || '').replace(/\\n/g, ' ') : ''; })()`);
    if (!String(after || '').includes(want)) {
      logErr('model switch: verify failed, current =', after);
      return false;
    }
    return true;
  } catch (e) {
    logErr('model switch error:', (e && e.message) || String(e));
    return false;
  }
}

async function runPrompt(session, text) {
  session.aborted = false;
  await ev(JS.closePopups).catch(() => {});

  // 1) 对话定位：已有 convId 且支持续聊 → 打开；否则新建
  if (session.convId) {
    const ok = await openConversation(session.convId);
    if (!ok) {
      logErr(`conversation ${session.convId} not found, starting a new one`);
      session.convId = null;
    }
  }
  if (!session.convId) {
    const ok = await ensureNewConversation();
    if (!ok) {
      const st = await getState();
      if (!st.hasInput) throw new Error(`${P.displayName} 页面未就绪（找不到输入框 ${P.selectors.input}），请确认应用已登录并停留在对话页。`);
    }
  }

  // 2) 模型（可选，仅当 profile.modelSwitch 配置时）
  if (P.modelSwitch && session.modelId) await ensureModel(session.modelId);

  // 3) 发送
  const before = await getState();
  const set = await ev(JS.setPrompt(text));
  if (!set || !set.ok) throw new Error('填写输入框失败（' + ((set && set.error) || 'unknown') + '）');
  await sleep(250);
  let clickRes = await ev(JS.clickSend);
  if (clickRes === 'disabled') {
    await ev(JS.setPrompt(text));
    await sleep(400);
    clickRes = await ev(JS.clickSend);
  }
  if (clickRes !== 'clicked') {
    throw new Error('发送按钮不可点击（' + clickRes + '），可能未登录或页面状态异常。');
  }
  logErr('prompt sent, waiting for reply ...');

  // 3) 流式读取：只发送已完成的 Markdown 顶层块，生成结束后补齐
  let lastText = '';
  let stable = 0;
  let gotReply = false;
  const start = Date.now();
  while (true) {
    if (session.aborted) {
      try { await ev(JS.clickStop); } catch {}
      return { cancelled: true };
    }
    if (Date.now() - start > P.timing.promptTimeoutMs) {
      return { timedOut: true, text: lastText };
    }
    await sleep(P.timing.pollMs);
    let st;
    try { st = await getState(); } catch (e) { logErr('state poll error:', e && e.message ? e.message : String(e)); continue; }
    if (!session.convId && st.convId) session.convId = st.convId;
    if (st.assistantCount > before.assistantCount) {
      gotReply = true;
      const full = st.lastText || '';
      const emit = st.generating ? (st.lastTextStable || '') : full;
      if (emit) {
        if (emit.startsWith(lastText)) {
          if (emit.length > lastText.length) {
            sendTextChunk(session.id, emit.slice(lastText.length));
            lastText = emit;
          }
        } else if (!lastText) {
          sendTextChunk(session.id, emit);
          lastText = emit;
        } else {
          logErr('markdown stream changed non-prefix; waiting for final sync');
        }
      }
      if (!st.generating && full.trim()) {
        stable++;
        if (stable >= P.timing.stablePolls) {
          if (full.startsWith(lastText)) {
            if (full.length > lastText.length) {
              sendTextChunk(session.id, full.slice(lastText.length));
              lastText = full;
            }
          } else if (!lastText) {
            sendTextChunk(session.id, full);
            lastText = full;
          } else {
            logErr('final markdown is not a prefix of streamed text; keeping streamed blocks');
          }
          break;
        }
      } else {
        stable = 0;
      }
    } else if (Date.now() - start > 12000 && !st.generating && st.sendDisabled) {
      let re = null;
      try { re = new RegExp(P.selectors.errorHintRegex); } catch {}
      if (re && re.test(String(st.bodyTail || ''))) {
        throw new Error(`${P.displayName} 未返回内容：可能额度不足/未登录/触发验证，请查看应用窗口提示。`);
      }
    }
  }
  if (!gotReply) throw new Error(`未捕获到 ${P.displayName} 的回复（可能发送失败或页面异常）。`);
  return { text: lastText };
}

// ---------------- ACP request handling ----------------
function modelList() {
  return P.models.map((m) => ({ modelId: m.modelId, name: m.name, description: m.description }));
}
function resolveModel(raw) {
  let s = String(raw || P.defaultModel || '').trim();
  const prefix = P.id + '/';
  if (s.toLowerCase().startsWith(prefix)) s = s.slice(prefix.length);
  const lower = s.toLowerCase();
  const hit = P.models.find((m) => m.modelId.toLowerCase() === lower || m.name.toLowerCase() === lower);
  return hit ? hit.modelId : P.defaultModel;
}

async function handleRequest(msg) {
  const { id, method, params } = msg;
  try {
    switch (method) {
      case 'initialize':
        reply(id, {
          protocolVersion: 1,
          agentInfo: { name: P.acp.agentName, version: P.acp.version },
          agentCapabilities: {
            loadSession: false,
            promptCapabilities: { text: true, image: false, audio: false, embeddedContext: true },
            mcpCapabilities: { http: false, sse: false },
          },
          authMethods: [],
        });
        break;

      case 'session/new': {
        const sessionId = P.id + '-' + randomUUID();
        sessions.set(sessionId, {
          id: sessionId,
          cwd: (params && params.cwd) || process.cwd(),
          modelId: P.defaultModel,
          convId: null,
          aborted: false,
          busy: false,
        });
        reply(id, {
          sessionId,
          models: { currentModelId: P.defaultModel, availableModels: modelList() },
          modes: { currentModeId: 'ui', availableModes: [{ id: 'ui', name: `${P.displayName} 桌面 UI 桥 (CDP)` }] },
        });
        break;
      }

      case 'session/set_model':
      case 'session/setModel': {
        const s = sessions.get(params && params.sessionId);
        if (!s) { replyError(id, -32602, 'Unknown sessionId'); break; }
        s.modelId = resolveModel((params && (params.modelId || params.model)) || P.defaultModel);
        reply(id, {});
        break;
      }

      case 'session/set_mode':
      case 'session/setMode':
      case 'session/set_config_option':
        reply(id, {});
        break;

      case 'session/prompt': {
        const s = sessions.get(params && params.sessionId);
        if (!s) { replyError(id, -32602, 'Unknown sessionId'); break; }
        const text = extractPromptText(params && params.prompt);
        if (!text) { replyError(id, -32602, 'Empty prompt'); break; }
        if (s.busy) { replyError(id, -32600, 'Session is busy'); break; }
        s.busy = true;
        const stopReason = await withUiQueue(async () => {
          if (!(await acquireFileLock())) {
            sendTextChunk(s.id, `\n[${P.displayName} UI 忙：等待其他线程释放桌面端超时，请稍后重试]\n`);
            return 'end_turn';
          }
          try {
            const r = await runPrompt(s, text);
            if (r.cancelled) return 'cancelled';
            if (r.timedOut) {
              sendTextChunk(s.id, `\n[${P.displayName} 响应超时（${Math.round(P.timing.promptTimeoutMs / 1000)}s），已返回已收到的部分内容]\n`);
              return 'end_turn';
            }
            return 'end_turn';
          } catch (e) {
            logErr('prompt error:', (e && (e.stack || e.message)) || String(e));
            sendTextChunk(s.id, `\n[${P.displayName} 执行失败] ${(e && e.message) || String(e)}\n`);
            return 'end_turn';
          } finally {
            releaseFileLock();
            s.busy = false;
          }
        });
        reply(id, { stopReason });
        break;
      }

      case 'session/close':
      case 'session/delete': {
        const s = sessions.get(params && params.sessionId);
        if (s) {
          s.aborted = true;
          sessions.delete(s.id);
        }
        reply(id, {});
        break;
      }

      default:
        replyError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    logErr('request error', method, (err && (err.stack || err.message)) || String(err));
    replyError(id, -32603, (err && err.message) || String(err));
  }
}

// ---------------- stdin loop ----------------
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.method === 'session/cancel' || msg.method === '$/cancel_request') {
      const sid = msg.params && msg.params.sessionId;
      const s = sid && sessions.get(sid);
      if (s) {
        s.aborted = true;
        ev(JS.clickStop).catch(() => {});
      }
      continue;
    }
    if (msg.id !== undefined && msg.method) handleRequest(msg);
  }
});
process.stdin.on('end', () => {
  try { releaseFileLock(); } catch {}
  process.exit(0);
});
process.on('exit', () => { try { releaseFileLock(); } catch {} });
process.on('uncaughtException', (e) => logErr('uncaught', (e && (e.stack || e.message)) || String(e)));
process.on('unhandledRejection', (e) => logErr('unhandled', (e && (e.stack || e.message)) || String(e)));
