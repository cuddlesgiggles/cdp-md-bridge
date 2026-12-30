#!/usr/bin/env node
// -----------------------------------------------------------------------------
// CDP 页面探针：列出目标页、自动猜测选择器、生成 profile 草稿、测试选择器
// -----------------------------------------------------------------------------
// 用法：
//   node probe.mjs --port 9333                         列出该端口上的 CDP 页面
//   node probe.mjs --port 9333 --target chatglm --draft [--out profile.json]
//                                                      连接目标页，扫描 DOM 并输出 profile 草稿
//   node probe.mjs --port 9333 --target chatglm --selector ".markdown-body"
//                                                      用通用 md-reader 插件试读该选择器的 Markdown
// 依赖：Node >= 22（全局 WebSocket），零第三方包。
// -----------------------------------------------------------------------------

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPagePluginSource } from './templates/md-reader.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function parseArgs(argv) {
  const out = { host: '127.0.0.1', port: 9222 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') out.port = Number(argv[++i]);
    else if (a === '--host') out.host = String(argv[++i]);
    else if (a === '--target') out.target = String(argv[++i]);
    else if (a === '--selector') out.selector = String(argv[++i]);
    else if (a === '--draft') out.draft = true;
    else if (a === '--out') out.out = String(argv[++i]);
    else if (a === '--json') out.json = true;
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

function httpGetJson(url, timeoutMs = 3000) {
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

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 0;
    this.pending = new Map();
    this.closed = false;
  }
  connect() {
    return new Promise((resolve, reject) => {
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

const PROBE_SCRIPT = `(() => {
  const cls = (el) => {
    if (!el) return '';
    const c = el.className;
    if (c && typeof c === 'object' && typeof c.baseVal === 'string') return c.baseVal;
    return String(c || '');
  };
  const vis = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    if (!r || !(r.width || r.height)) return false;
    const st = window.getComputedStyle ? getComputedStyle(el) : null;
    if (st && (st.display === 'none' || st.visibility === 'hidden')) return false;
    return true;
  };
  const cssEsc = (s) => (window.CSS && CSS.escape) ? CSS.escape(s) : String(s).replace(/([^a-zA-Z0-9_-])/g, '\\\\$1');
  const uniq = (s) => { try { return document.querySelectorAll(s).length === 1; } catch { return false; } };
  const selectorOf = (el) => {
    if (!el || el.nodeType !== 1) return '';
    if (el.id) { const s = '#' + cssEsc(el.id); if (uniq(s)) return s; }
    const classes = [...el.classList].filter((c) => c && !/^(active|hover|focus|selected|open|show)$/i.test(c)).slice(0, 3);
    if (classes.length) {
      const s = el.tagName.toLowerCase() + classes.map((c) => '.' + cssEsc(c)).join('');
      if (uniq(s)) return s;
    }
    const parts = [];
    let cur = el;
    for (let i = 0; cur && cur.nodeType === 1 && i < 6; i++) {
      let part = cur.tagName.toLowerCase();
      const cs = [...cur.classList].filter((c) => c).slice(0, 2).map((c) => '.' + cssEsc(c)).join('');
      if (cs) part += cs;
      const parent = cur.parentElement;
      if (parent) {
        const sibs = [...parent.children].filter((x) => x.tagName === cur.tagName);
        if (sibs.length > 1) part += ':nth-of-type(' + (sibs.indexOf(cur) + 1) + ')';
      }
      parts.unshift(part);
      const cand = parts.join(' > ');
      if (uniq(cand)) return cand;
      cur = parent;
    }
    return parts.join(' > ');
  };
  const rectOf = (el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; };

  const inputs = [...document.querySelectorAll('textarea, input[type="text"], input:not([type]), [contenteditable="true"], [contenteditable=""]')]
    .filter(vis).slice(0, 12)
    .map((el) => ({
      tag: el.tagName.toLowerCase(),
      cls: cls(el),
      id: el.id || '',
      placeholder: el.getAttribute('placeholder') || '',
      ariaLabel: el.getAttribute('aria-label') || '',
      contenteditable: el.isContentEditable === true,
      rect: rectOf(el),
      selector: selectorOf(el),
    }));
  const inputEl = [...document.querySelectorAll('textarea, input[type="text"], [contenteditable="true"], [contenteditable=""]')].filter(vis)[0] || null;
  const inputRect = inputEl ? inputEl.getBoundingClientRect() : null;

  const buttons = [...document.querySelectorAll('button, [role="button"], a')].filter(vis).slice(0, 80)
    .map((el) => {
      const r = el.getBoundingClientRect();
      let nearInput = false;
      if (inputRect) {
        const dx = Math.max(0, Math.max(inputRect.left - r.right, r.left - inputRect.right));
        const dy = Math.max(0, Math.max(inputRect.top - r.bottom, r.top - inputRect.bottom));
        nearInput = dx < 160 && dy < 120;
      }
      return {
        tag: el.tagName.toLowerCase(),
        text: String(el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 40),
        ariaLabel: el.getAttribute('aria-label') || '',
        title: el.getAttribute('title') || '',
        cls: cls(el),
        html: String(el.innerHTML || '').slice(0, 100),
        nearInput,
        disabled: !!el.disabled,
        rect: rectOf(el),
        selector: selectorOf(el),
      };
    });

  const hist = new Map();
  for (const el of document.querySelectorAll('body *')) {
    if (!vis(el)) continue;
    const tokens = cls(el).split(/\\s+/).filter(Boolean);
    if (!tokens.length) continue;
    const text = String(el.innerText || '').trim();
    for (const tok of tokens) {
      if (tok.length > 60) continue;
      if (!/markdown|prose|message|assistant|answer|reply|response|turn|chat|item|content|md-body|reason|think/i.test(tok)) continue;
      const key = '.' + cssEsc(tok);
      let h = hist.get(key);
      if (!h) { h = { selector: key, count: 0, textTotal: 0, sample: '', maxDepthTag: el.tagName.toLowerCase() }; hist.set(key, h); }
      h.count++;
      h.textTotal += text.length;
      if (!h.sample && text.length > 20) h.sample = text.slice(0, 120);
    }
  }
  const candidates = [...hist.values()].sort((a, b) => b.count - a.count || b.textTotal - a.textTotal).slice(0, 30);

  const stopHints = [...document.querySelectorAll('button, [role="button"]')].filter(vis)
    .filter((el) => /stop|generating|abort|停止|中止/i.test(cls(el) + ' ' + (el.getAttribute('aria-label') || '') + ' ' + String(el.innerText || '')))
    .slice(0, 10)
    .map((el) => ({ text: String(el.innerText || '').trim().slice(0, 30), ariaLabel: el.getAttribute('aria-label') || '', cls: cls(el), selector: selectorOf(el) }));

  return {
    url: location.href,
    origin: location.origin,
    path: location.pathname,
    title: document.title,
    readyState: document.readyState,
    inputs,
    buttons,
    candidates,
    stopHints,
    bodyTextSample: String(document.body ? document.body.innerText : '').slice(0, 600),
  };
})()`;

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function guessUrlPattern(pathname) {
  const esc = escapeRegex(pathname || '/');
  if (/[0-9a-fA-F]{8,}/.test(esc)) return esc.replace(/[0-9a-fA-F]{8,}/g, '([0-9a-fA-F]+)');
  if (/\/\d{2,}(\/|$)/.test(esc)) return esc.replace(/\/\d{2,}(\/|$)/g, '/([0-9]+)$1');
  if (/[0-9a-fA-F]{8,}/.test(pathname || '')) return escapeRegex(pathname).replace(/[0-9a-fA-F]{8,}/g, '([0-9a-fA-F]+)');
  return '';
}

function buildDraft(probe, args) {
  const notes = [];
  const pickInput = (probe.inputs || []).find((i) => i.tag === 'textarea' || i.contenteditable) || (probe.inputs || [])[0] || null;
  const inputSel = pickInput ? pickInput.selector : 'textarea';
  const inputKind = pickInput && pickInput.contenteditable ? 'contenteditable' : 'textarea';

  const btns = probe.buttons || [];
  const scoreBtn = (b) => {
    const hay = `${b.text} ${b.ariaLabel} ${b.title} ${b.cls}`;
    let s = 0;
    if (/发送|send|submit|提交/i.test(hay)) s += 10;
    if (b.nearInput) s += 4;
    if (/button|btn/i.test(b.cls)) s += 1;
    if (b.disabled) s -= 1;
    return s;
  };
  const sendBtn = btns.slice().sort((a, b) => scoreBtn(b) - scoreBtn(a))[0] || null;
  if (!sendBtn) notes.push('未自动识别发送按钮，请手动填写 selectors.sendButton');
  else if (scoreBtn(sendBtn) < 8) notes.push('发送按钮为低置信度猜测，请人工确认 selectors.sendButton：' + sendBtn.selector);

  const cands = probe.candidates || [];
  const pickByRe = (re) => cands.find((c) => re.test(c.selector));
  const mdPick = pickByRe(/markdown|md-body|prose/i) || pickByRe(/answer|reply|response|content/i) || null;
  const itemPick = pickByRe(/assistant|message|turn|item/i) || null;
  if (!mdPick) notes.push('未识别 Markdown 正文容器，请手动填写 selectors.markdownBody（默认 .markdown-body）');
  if (!itemPick) notes.push('未识别单条助手消息容器，selectors.assistantItem 留空将扫描整个文档的 markdownBody');

  const stopClass = (probe.stopHints || []).map((s) => {
    const m = String(s.cls || '').match(/[A-Za-z0-9_-]*(stop|generating|abort|loading)[A-Za-z0-9_-]*/i);
    return m ? m[0] : '';
  }).find(Boolean) || '';
  if (!stopClass) notes.push('未识别“生成中”标记（generatingClass/stopSelector），留空时只能依赖回复数量增长 + 静默判定');

  const urlPattern = guessUrlPattern(probe.path || '');
  const curPath = probe.path || '/';
  let openUrlTemplate = '';
  if (urlPattern) {
    if (/[0-9a-fA-F]{8,}/.test(curPath)) openUrlTemplate = probe.origin + curPath.replace(/[0-9a-fA-F]{8,}/, '{id}');
    else if (/\/\d{2,}(\/|$)/.test(curPath)) openUrlTemplate = probe.origin + curPath.replace(/\/\d{2,}/, '/{id}');
  }

  const profile = {
    id: 'my-app',
    displayName: 'My App (待改名)',
    acp: { agentName: 'My App (via CDP UI bridge)', version: '1.0.0' },
    app: {
      mode: 'attach',
      exe: '',
      launchArgs: [`--remote-debugging-port=${args.port}`],
      cdpPort: Number(args.port) || 9222,
      lockDir: '',
    },
    page: {
      urlMatch: probe.origin ? probe.origin.replace(/^https?:\/\//, '') : '',
      homeUrl: probe.origin ? probe.origin + '/' : '',
      readySelector: inputSel,
    },
    selectors: {
      input: inputSel,
      inputKind,
      sendButton: sendBtn ? sendBtn.selector : 'button[type="submit"]',
      sendDisabledClass: 'disabled',
      generatingClass: stopClass,
      stopSelector: '',
      generatingHtmlRegex: '',
      assistantItem: itemPick ? itemPick.selector : '',
      markdownBody: mdPick ? mdPick.selector : '.markdown-body',
      excludeClosest: '',
      messageRow: '',
      newChatButton: '',
      closePopups: [],
    },
    conversation: {
      urlPattern,
      openUrlTemplate,
      supportsResume: Boolean(openUrlTemplate),
    },
    models: [{ modelId: 'default', name: 'default', description: '界面当前选中的模型' }],
    defaultModel: 'default',
    timing: {
      promptTimeoutMs: 1800000,
      appWaitMs: 40000,
      connectWaitMs: 30000,
      readyWaitMs: 25000,
      pollMs: 400,
      stablePolls: 2,
    },
    _probe: {
      generatedAt: new Date().toISOString(),
      url: probe.url,
      title: probe.title,
      notes,
    },
  };
  return profile;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(
      'Usage:\n' +
      '  node probe.mjs --port 9333\n' +
      '  node probe.mjs --port 9333 --target <url-substr> --draft [--out profile.json]\n' +
      '  node probe.mjs --port 9333 --target <url-substr> --selector "<css>"\n'
    );
    return;
  }
  const base = `http://${args.host}:${args.port}`;
  const ver = await httpGetJson(`${base}/json/version`, 2000);
  if (!ver) {
    process.stderr.write(`无法连接 CDP：${base}（请确认应用已带 --remote-debugging-port=${args.port} 启动）\n`);
    process.exitCode = 1;
    return;
  }
  const list = await httpGetJson(`${base}/json/list`, 3000);
  const pages = (Array.isArray(list) ? list : []).filter((t) => t && t.type === 'page');
  if (!args.target && !args.selector && !args.draft) {
    process.stdout.write(`CDP ${ver.Browser || ''} @ ${base}\n`);
    for (const p of pages) {
      process.stdout.write(`- ${p.title || '(no title)'}\n  url: ${p.url}\n  ws : ${p.webSocketDebuggerUrl}\n`);
    }
    if (!pages.length) process.stdout.write('(没有 page 目标)\n');
    return;
  }
  const target = args.target
    ? pages.find((p) => (p.url || '').includes(args.target) || (p.title || '').includes(args.target))
    : pages[0];
  if (!target) {
    process.stderr.write(`未找到匹配的目标页：${args.target || '(任意)'}\n可用页面：\n` + pages.map((p) => `- ${p.title} | ${p.url}`).join('\n') + '\n');
    process.exitCode = 1;
    return;
  }
  const c = new CdpClient(target.webSocketDebuggerUrl);
  await c.connect();
  try {
    if (args.selector) {
      const source = createPagePluginSource({ markdownBody: args.selector, assistantItem: '', excludeClosest: '' });
      const res = await c.evalJs(`(() => {
        ${source};
        const r = window.__uiMdReader;
        const el = document.querySelector(${JSON.stringify(args.selector)});
        return { ok: !!el, count: document.querySelectorAll(${JSON.stringify(args.selector)}).length, markdown: r ? r.extractFromDocument() : '' };
      })()`, 15000);
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      return;
    }
    const probe = await c.evalJs(PROBE_SCRIPT, 20000);
    if (args.draft) {
      const draft = buildDraft(probe, args);
      const text = JSON.stringify(draft, null, 2);
      if (args.out) {
        fs.writeFileSync(args.out, text + '\n', 'utf8');
        process.stderr.write(`profile 草稿已写入：${args.out}\n`);
      } else {
        process.stdout.write(text + '\n');
      }
      if (!args.json) {
        process.stderr.write('\n== 探测摘要 ==\n');
        process.stderr.write(`URL: ${probe.url}\n`);
        process.stderr.write(`输入框候选: ${(probe.inputs || []).length}，按钮: ${(probe.buttons || []).length}，容器候选: ${(probe.candidates || []).length}\n`);
        process.stderr.write('输入框: ' + JSON.stringify((probe.inputs || []).slice(0, 3)) + '\n');
        process.stderr.write('候选容器: ' + JSON.stringify((probe.candidates || []).slice(0, 8)) + '\n');
        if (draft._probe.notes.length) process.stderr.write('注意:\n- ' + draft._probe.notes.join('\n- ') + '\n');
      }
    } else {
      process.stdout.write(JSON.stringify(probe, null, 2) + '\n');
    }
  } finally {
    c.close();
  }
}

main().catch((e) => {
  process.stderr.write((e && e.stack) || String(e));
  process.stderr.write('\n');
  process.exitCode = 1;
});
