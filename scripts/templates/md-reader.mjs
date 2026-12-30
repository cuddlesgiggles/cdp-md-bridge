#!/usr/bin/env node
// -----------------------------------------------------------------------------
// Generic Markdown receipt page plugin for CDP UI bridges (DOM -> GFM Markdown)
// -----------------------------------------------------------------------------
// 用法：由 cdp-acp-bridge.mjs 通过 CDP Runtime.evaluate 注入到目标页面。
// 页面里会挂载 window[readerName]（默认 __uiMdReader）：
//   { version, nodeToMarkdown(el), extractFromAssistantItem(itemEl),
//     extractStableFromAssistantItem(itemEl, generating),
//     extractFromDocument(), extractStableFromDocument(generating), normalizeOut }
//
// 配置（createPagePluginSource(cfg)）：
//   readerName      挂载到 window 的属性名，默认 '__uiMdReader'
//   assistantItem   单条助手消息容器选择器（可选；不填则扫描整个文档的 markdownBody）
//   markdownBody    Markdown 正文容器选择器，默认 '.markdown-body'
//   excludeClosest  需排除的祖先选择器（思考过程/任务过程/折叠区等，可选）
//
// 设计要点：
//   - 只做“DOM -> 规范 GFM”的序列化，不依赖任何框架内部状态；
//   - 跳过复制按钮、代码块工具栏、aria-hidden、display:none 等 UI 噪声；
//   - 流式安全：generating=true 时跳过最后一个顶层块（它可能还在增长/未闭合），
//     返回 { full, stable }，且 stable 永远是 full 的前缀，桥接器据此增量回传。
// -----------------------------------------------------------------------------

function pagePlugin(cfg) {
  const VERSION = '1.0.0';
  const S = Object.assign({
    readerName: '__uiMdReader',
    assistantItem: '',
    markdownBody: '.markdown-body',
    excludeClosest: '',
  }, cfg || {});
  const NAME = S.readerName || '__uiMdReader';
  try {
    if (window[NAME] && window[NAME].version === VERSION) return window[NAME];
  } catch {}

  const BLOCK_TAGS = new Set([
    'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DETAILS', 'DIV', 'DL', 'DT',
    'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
    'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'UL',
  ]);
  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'BUTTON', 'TEXTAREA', 'SELECT',
    'CANVAS', 'VIDEO', 'AUDIO', 'IFRAME', 'OBJECT', 'EMBED',
  ]);
  const SKIP_CLASS_RE = /(^|[\s_-])(copy|copy-btn|copy-button|code-copy|code-block-header|code-header|code-toolbar|toolbar|katex-html|sr-only|visually-hidden|core-expandable-section|expandable-section)([\s_-]|$)/i;

  function isEl(n) { return !!n && n.nodeType === 1; }
  function tagOf(n) { return isEl(n) ? String(n.tagName || '').toUpperCase() : ''; }
  function clsOf(n) {
    if (!isEl(n)) return '';
    try {
      const c = (typeof n.className === 'string' && n.className) || (n.getAttribute && n.getAttribute('class')) || '';
      return String(c);
    } catch { return ''; }
  }
  function attr(n, name) {
    try { return (n && n.getAttribute && n.getAttribute(name)) || ''; } catch { return ''; }
  }
  function hasAttr(n, name) {
    try { return !!(n && n.hasAttribute && n.hasAttribute(name)); } catch { return false; }
  }
  function normInline(s) {
    return String(s == null ? '' : s).replace(/\u00a0/g, ' ').replace(/[ \t\r\n\f]+/g, ' ');
  }
  function isHidden(n) {
    if (!isEl(n)) return false;
    const t = tagOf(n);
    if (SKIP_TAGS.has(t)) return true;
    if (attr(n, 'aria-hidden') === 'true' || hasAttr(n, 'hidden')) return true;
    const style = attr(n, 'style');
    if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test(style)) return true;
    const c = clsOf(n);
    if (c && SKIP_CLASS_RE.test(c)) return true;
    return false;
  }
  function codeSpan(text) {
    let s = String(text == null ? '' : text).replace(/\u00a0/g, ' ').replace(/\s*\n\s*/g, ' ');
    if (!s) return '';
    const runs = s.match(/`+/g) || [];
    let n = 1;
    for (const r of runs) if (r.length >= n) n = r.length + 1;
    const fence = '`'.repeat(n);
    const pad = (n > 1 || s.startsWith('`') || s.endsWith('`')) ? ' ' : '';
    return fence + pad + s + pad + fence;
  }
  function wrapMark(inner, mark) {
    if (!inner) return '';
    const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner);
    if (!m || !m[2]) return inner;
    return m[1] + mark + m[2] + mark + m[3];
  }
  function katexTex(el) {
    try {
      const ann = el.querySelector && el.querySelector('annotation[encoding="application/x-tex"], annotation');
      return ann ? String(ann.textContent || '').trim() : '';
    } catch { return ''; }
  }
  function serializeInline(node) {
    if (!node) return '';
    if (node.nodeType === 3) return normInline(node.nodeValue);
    if (node.nodeType !== 1) return '';
    if (isHidden(node)) return '';
    const t = tagOf(node);
    const c = clsOf(node);

    // KaTeX 公式（DOM 里是双层结构，取 MathML annotation 里的 TeX 源）
    if (c && /(^|\s)katex-display(\s|$)/.test(c)) {
      const tex = katexTex(node);
      return tex ? '\n\n$$\n' + tex + '\n$$\n\n' : '';
    }
    if (c && /(^|\s)katex(\s|$)/.test(c)) {
      const tex = katexTex(node);
      return tex ? '$' + tex + '$' : '';
    }

    if (t === 'BR') return '  \n';
    if (t === 'CODE') {
      const raw = String(node.textContent || '');
      if (!raw.trim()) return '';
      return codeSpan(raw);
    }
    if (t === 'STRONG' || t === 'B') return wrapMark(serializeChildrenInline(node), '**');
    if (t === 'EM' || t === 'I') return wrapMark(serializeChildrenInline(node), '*');
    if (t === 'DEL' || t === 'S' || t === 'STRIKE') return wrapMark(serializeChildrenInline(node), '~~');
    if (t === 'KBD') return codeSpan(node.textContent || '');
    if (t === 'IMG') {
      const alt = attr(node, 'alt') || '';
      const src = attr(node, 'src') || attr(node, 'data-src') || '';
      if (!src) return alt;
      return '![' + alt.replace(/[\[\]]/g, '') + '](' + src.replace(/ /g, '%20') + ')';
    }
    if (t === 'A') {
      const inner = serializeChildrenInline(node).trim();
      const href = attr(node, 'href') || '';
      if (!href || /^javascript:/i.test(href)) return inner;
      if (!inner) return '';
      return '[' + inner + '](' + href.replace(/ /g, '%20').replace(/\)/g, '%29') + ')';
    }
    if (t === 'INPUT') {
      if (String(attr(node, 'type')).toLowerCase() === 'checkbox') {
        return (node.checked || hasAttr(node, 'checked')) ? '[x] ' : '[ ] ';
      }
      return '';
    }
    if (t === 'SUP' || t === 'SUB' || t === 'MARK' || t === 'SMALL' || t === 'U') return serializeChildrenInline(node);
    return serializeChildrenInline(node);
  }
  function serializeChildrenInline(node) {
    let out = '';
    const kids = node.childNodes || [];
    for (let i = 0; i < kids.length; i++) out += serializeInline(kids[i]);
    return out;
  }

  function renderPre(pre) {
    let codeEl = null;
    try { codeEl = pre.querySelector ? pre.querySelector('code') : null; } catch {}
    let text = String((codeEl || pre).textContent || '');
    text = text.replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '');
    let lang = '';
    const clsStr = clsOf(codeEl) + ' ' + clsOf(pre);
    const m = clsStr.match(/(?:language|lang)-([A-Za-z0-9_+#.-]+)/i);
    if (m) lang = m[1];
    if (!lang) {
      let cur = pre;
      for (let i = 0; i < 3 && cur; i++, cur = cur.parentElement) {
        const dl = attr(cur, 'data-language') || attr(cur, 'data-lang') || attr(cur, 'data-language-id');
        if (dl) { lang = String(dl).trim(); break; }
      }
    }
    if (!lang && pre.parentElement) {
      try {
        const header = pre.parentElement.querySelector('[class*="header"], [class*="lang"], [class*="title"]');
        if (header) {
          const ht = normInline(header.textContent || '').trim();
          if (/^[A-Za-z0-9_+#.-]{1,20}$/.test(ht)) lang = ht;
        }
      } catch {}
    }
    let fence = '```';
    while (text.indexOf(fence) !== -1) fence += '`';
    return fence + lang + '\n' + text + '\n' + fence;
  }

  function renderTable(table) {
    let trs = [];
    try { trs = Array.from(table.querySelectorAll('tr')); } catch {}
    const rows = [];
    for (const tr of trs) {
      const cells = [];
      const kids = tr.children || [];
      for (const c of kids) {
        const ct = tagOf(c);
        if (ct !== 'TH' && ct !== 'TD') continue;
        let s = serializeInline(c).replace(/\n+/g, '<br>').trim();
        s = s.replace(/\|/g, '\\|');
        cells.push(s);
      }
      if (cells.length) rows.push(cells);
    }
    if (!rows.length) return '';
    let cols = 0;
    for (const r of rows) if (r.length > cols) cols = r.length;
    const pad = (r) => { const x = r.slice(); while (x.length < cols) x.push(''); return x; };
    const header = pad(rows[0]);
    const sep = header.map(() => '---');
    const out = ['| ' + header.join(' | ') + ' |', '| ' + sep.join(' | ') + ' |'];
    for (let i = 1; i < rows.length; i++) out.push('| ' + pad(rows[i]).join(' | ') + ' |');
    return out.join('\n');
  }

  function renderList(list) {
    const ordered = tagOf(list) === 'OL';
    let idx = Number(attr(list, 'start') || 1) || 1;
    const lines = [];
    const items = [];
    const kids = list.children || [];
    for (const k of kids) {
      const kt = tagOf(k);
      if (kt === 'LI') items.push(k);
      else if (kt === 'UL' || kt === 'OL') items.push({ __sublist: k });
    }
    for (const item of items) {
      if (item && item.__sublist) {
        const sub = renderList(item.__sublist);
        if (sub) lines.push(sub);
        continue;
      }
      const li = item;
      const marker = ordered ? (idx++) + '.' : '-';
      let taskPrefix = '';
      try {
        const cb = li.querySelector && li.querySelector('input[type="checkbox"]');
        if (cb) taskPrefix = (cb.checked || hasAttr(cb, 'checked')) ? '[x] ' : '[ ] ';
      } catch {}
      const parts = [];
      let inlineBuf = '';
      const flush = () => {
        const s = inlineBuf.replace(/[ \t]+\n/g, '\n').trim();
        if (s) parts.push({ type: 'inline', text: s });
        inlineBuf = '';
      };
      const liKids = li.childNodes || [];
      for (const gc of liKids) {
        if (isEl(gc) && (tagOf(gc) === 'UL' || tagOf(gc) === 'OL')) {
          flush();
          const sub = renderList(gc);
          if (sub) parts.push({ type: 'nested', text: sub });
          continue;
        }
        if (isEl(gc) && tagOf(gc) === 'INPUT' && String(attr(gc, 'type')).toLowerCase() === 'checkbox') continue;
        if (isEl(gc) && (tagOf(gc) === 'P' || tagOf(gc) === 'DIV' || tagOf(gc) === 'PRE' || tagOf(gc) === 'BLOCKQUOTE' || tagOf(gc) === 'TABLE')) {
          if (tagOf(gc) === 'P') {
            flush();
            const t = serializeInline(gc).trim();
            if (t) parts.push({ type: 'inline', text: t });
          } else {
            flush();
            const b = renderBlock(gc);
            if (b) parts.push({ type: 'block', text: b });
          }
          continue;
        }
        inlineBuf += serializeInline(gc);
      }
      flush();
      const indent = ' '.repeat(marker.length + 1);
      if (!parts.length) { lines.push(marker + (taskPrefix ? ' ' + taskPrefix.trim() : '')); continue; }
      let first = true;
      for (const part of parts) {
        if (part.type === 'inline') {
          if (first) { lines.push(marker + ' ' + taskPrefix + part.text); first = false; }
          else lines.push(indent + part.text);
        } else {
          const sub = String(part.text || '').split('\n').map((l) => (l ? indent + l : l)).join('\n');
          if (first) { lines.push(marker + (taskPrefix ? ' ' + taskPrefix.trim() : '')); first = false; }
          if (sub) lines.push(sub);
        }
      }
    }
    return lines.join('\n');
  }

  function renderBlock(el) {
    const t = tagOf(el);
    const c = clsOf(el);
    if (c && /(^|\s)katex-display(\s|$)/.test(c)) {
      const tex = katexTex(el);
      return tex ? '$$\n' + tex + '\n$$' : '';
    }
    if (/^H[1-6]$/.test(t)) {
      const level = Number(t.charAt(1));
      const text = serializeInline(el).trim();
      if (!text) return '';
      return '#'.repeat(level) + ' ' + text;
    }
    if (t === 'P') return serializeInline(el).trim();
    if (t === 'HR') return '---';
    if (t === 'PRE') return renderPre(el);
    if (t === 'BLOCKQUOTE') {
      const inner = renderBlocks(el);
      if (!inner) return '';
      return inner.split('\n').map((l) => (l ? '> ' + l : '>')).join('\n');
    }
    if (t === 'UL' || t === 'OL') return renderList(el);
    if (t === 'TABLE') return renderTable(el);
    if (t === 'FIGCAPTION') {
      const s = serializeInline(el).trim();
      return s ? '*' + s + '*' : '';
    }
    if (t === 'DETAILS') {
      const parts = [];
      let summary = '';
      const kids = el.childNodes || [];
      for (const k of kids) {
        if (isEl(k) && tagOf(k) === 'SUMMARY') { summary = serializeInline(k).trim(); continue; }
        if (isEl(k) && isHidden(k)) continue;
        const seg = isEl(k) && BLOCK_TAGS.has(tagOf(k)) ? renderBlock(k) : serializeInline(k).trim();
        if (seg) parts.push(seg);
      }
      const head = summary ? '**' + summary + '**' : '';
      return [head, parts.join('\n\n')].filter(Boolean).join('\n\n');
    }
    if (t === 'DL') {
      const lines = [];
      const kids = el.children || [];
      for (const k of kids) {
        const kt = tagOf(k);
        if (kt === 'DT') { const s = serializeInline(k).trim(); if (s) lines.push('**' + s + '**'); }
        else if (kt === 'DD') { const s = serializeInline(k).trim(); if (s) lines.push(s); }
      }
      return lines.join('\n\n');
    }
    if (t === 'LI') {
      return serializeInline(el).trim();
    }
    return renderBlocks(el);
  }

  function isBlockNode(n) {
    if (!isEl(n)) return false;
    const t = tagOf(n);
    if (BLOCK_TAGS.has(t)) return true;
    const c = clsOf(n);
    if (/(^|\s)(katex-display|code-block|markdown-table)(\s|$)/.test(c)) return true;
    return false;
  }

  function renderBlocks(root) {
    const blocks = [];
    let inlineBuf = '';
    const flush = () => {
      const s = inlineBuf.replace(/[ \t]+\n/g, '\n').trim();
      if (s) blocks.push(s);
      inlineBuf = '';
    };
    const kids = root.childNodes || [];
    for (const child of kids) {
      if (child.nodeType === 3) { inlineBuf += normInline(child.nodeValue); continue; }
      if (child.nodeType !== 1) continue;
      if (isHidden(child)) continue;
      if (isBlockNode(child)) {
        flush();
        const b = renderBlock(child);
        if (b && b.trim()) blocks.push(b);
      } else {
        inlineBuf += serializeInline(child);
      }
    }
    flush();
    return blocks.join('\n\n');
  }

  function normalizeOut(md) {
    return String(md || '')
      .replace(/\r\n?/g, '\n')
      .replace(/\u00a0/g, ' ')
      .replace(/[ \t]+$/gm, (m) => (m === '  ' ? '  ' : '')) // 保留 Markdown 硬换行的两个空格
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function nodeToMarkdown(el) {
    if (!isEl(el)) return '';
    return normalizeOut(renderBlocks(el));
  }

  // 渲染一个 markdown-body 的顶层块；dropLast=true 时跳过最后一个顶层块
  // （流式生成中最后一个块还可能继续增长/补全闭合标记，先不发送，保证已发送内容始终是新结果的前缀）
  function renderTopLevel(md, dropLast) {
    const kids = [];
    const list = md.childNodes || [];
    for (const c of list) {
      if (c.nodeType === 3) { if (normInline(c.nodeValue).trim()) kids.push(c); }
      else if (c.nodeType === 1 && !isHidden(c)) kids.push(c);
    }
    const use = dropLast ? kids.slice(0, Math.max(0, kids.length - 1)) : kids;
    const blocks = [];
    let inlineBuf = '';
    const flush = () => {
      const s = inlineBuf.replace(/[ \t]+\n/g, '\n').trim();
      if (s) blocks.push(s);
      inlineBuf = '';
    };
    for (const child of use) {
      if (child.nodeType === 3) { inlineBuf += normInline(child.nodeValue); continue; }
      if (isBlockNode(child)) {
        flush();
        const b = renderBlock(child);
        if (b && b.trim()) blocks.push(b);
      } else {
        inlineBuf += serializeInline(child);
      }
    }
    flush();
    return normalizeOut(blocks.join('\n\n'));
  }

  function isExcluded(m) {
    if (!S.excludeClosest) return false;
    try { return !!(m.closest && m.closest(S.excludeClosest)); } catch { return false; }
  }
  function topLevelBodies(root) {
    let mds = [];
    try {
      mds = Array.from(root.querySelectorAll(S.markdownBody)).filter((m) => {
        if (isExcluded(m)) return false;
        // 只取顶层正文容器，避免嵌套时重复输出
        const p = m.parentElement;
        if (p && p.closest && p.closest(S.markdownBody)) return false;
        return true;
      });
    } catch {}
    return mds;
  }
  function lastAssistantItem() {
    if (!S.assistantItem) return null;
    try {
      const items = Array.from(document.querySelectorAll(S.assistantItem));
      return items[items.length - 1] || null;
    } catch { return null; }
  }

  function extractFromAssistantItem(item) {
    if (!isEl(item)) return '';
    const mds = topLevelBodies(item);
    const parts = [];
    for (const m of mds) {
      const md = nodeToMarkdown(m);
      if (md) parts.push(md);
    }
    if (parts.length) return normalizeOut(parts.join('\n\n'));
    return normalizeOut(String(item.innerText || '').trim());
  }

  // 流式安全输出：generating=true 时最后一个顶层块视为“未完成”，只输出之前的完整块；
  // generating=false 时输出全部。返回值 { full, stable }，stable 始终是 full 的前缀。
  function extractStableFromAssistantItem(item, generating) {
    if (!isEl(item)) return { full: '', stable: '' };
    const mds = topLevelBodies(item);
    if (!mds.length) {
      const fb = normalizeOut(String(item.innerText || '').trim());
      return { full: fb, stable: generating ? '' : fb };
    }
    const fullParts = [];
    const stableParts = [];
    for (let i = 0; i < mds.length; i++) {
      const isLast = i === mds.length - 1;
      const full = renderTopLevel(mds[i], false);
      const stable = renderTopLevel(mds[i], !!generating && isLast);
      if (full) fullParts.push(full);
      if (stable) stableParts.push(stable);
    }
    const full = normalizeOut(fullParts.join('\n\n'));
    const stable = normalizeOut(stableParts.join('\n\n'));
    return { full, stable: full.startsWith(stable) ? stable : '' };
  }

  // 未配置 assistantItem 时：扫描整个文档的顶层 markdownBody
  function extractFromDocument() {
    if (S.assistantItem) {
      const item = lastAssistantItem();
      return item ? extractFromAssistantItem(item) : '';
    }
    const parts = [];
    for (const m of topLevelBodies(document)) {
      const md = nodeToMarkdown(m);
      if (md) parts.push(md);
    }
    return normalizeOut(parts.join('\n\n'));
  }
  function extractStableFromDocument(generating) {
    if (S.assistantItem) {
      const item = lastAssistantItem();
      return item ? extractStableFromAssistantItem(item, generating) : { full: '', stable: '' };
    }
    const mds = topLevelBodies(document);
    if (!mds.length) return { full: '', stable: '' };
    const fullParts = [];
    const stableParts = [];
    for (let i = 0; i < mds.length; i++) {
      const isLast = i === mds.length - 1;
      const full = renderTopLevel(mds[i], false);
      const stable = renderTopLevel(mds[i], !!generating && isLast);
      if (full) fullParts.push(full);
      if (stable) stableParts.push(stable);
    }
    const full = normalizeOut(fullParts.join('\n\n'));
    const stable = normalizeOut(stableParts.join('\n\n'));
    return { full, stable: full.startsWith(stable) ? stable : '' };
  }

  const api = {
    version: VERSION,
    nodeToMarkdown,
    extractFromAssistantItem,
    extractStableFromAssistantItem,
    extractFromDocument,
    extractStableFromDocument,
    normalizeOut,
  };
  try { window[NAME] = api; } catch {}
  return api;
}

// 生成注入到页面渲染进程的自包含源码（IIFE）
export function createPagePluginSource(cfg) {
  return '(' + pagePlugin.toString() + ')(' + JSON.stringify(cfg || {}) + ')';
}

// 默认配置（assistantItem 为空、markdownBody=.markdown-body）
export const PAGE_PLUGIN_SOURCE = createPagePluginSource({});

// Node 侧 Markdown 规整（用于最终回执或单元测试）
export function normalizeMarkdown(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+$/gm, (m) => (m === '  ' ? '  ' : ''))
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export const PLUGIN_VERSION = '1.0.0';
export const PLUGIN_ID = 'ui-md-reader';

// 直接运行时可做自检：打印插件元信息
if (process.argv[1] && /md-reader\.mjs$/i.test(process.argv[1].replace(/\\/g, '/'))) {
  process.stdout.write(JSON.stringify({
    plugin: PLUGIN_ID,
    version: PLUGIN_VERSION,
    pagePluginSourceBytes: Buffer.byteLength(PAGE_PLUGIN_SOURCE, 'utf8'),
    exports: ['createPagePluginSource', 'PAGE_PLUGIN_SOURCE', 'normalizeMarkdown', 'PLUGIN_ID', 'PLUGIN_VERSION'],
  }, null, 2) + '\n');
}
