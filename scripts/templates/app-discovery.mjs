// -----------------------------------------------------------------------------
// 应用自动发现（shared by install.mjs / cdp-acp-bridge.mjs，Node >= 22，零依赖）
// -----------------------------------------------------------------------------
// 目标：让 profile 不必写死本机 exe 路径——换一台电脑装了技能 + T3 Code，
// 桥也能自己找到桌面 AI 客户端（智谱清言 / Trae CN / 任何 discovery 可描述的应用）。
//
// profile 中配置（app.discovery）：
//   "discovery": {
//     "exeNames":  ["智谱清言.exe", "chatglm.exe"],        // 要找的可执行文件名
//     "dirNames":  ["chatglm", "ChatGLM", "智谱清言", "ZP"], // 目录名（匹配固定盘根 + 一级子目录）
//     "extraDirs": ["%LOCALAPPDATA%/Programs/Trae CN",       // 显式候选目录（支持 %ENV% 展开）
//                   "%APPDATA%/../Local/Programs/App"],
//     "maxDepth": 2                                           // 匹配目录内递归找 exe 的深度（默认 2）
//   }
//
// 解析顺序（resolveAppExe）：
//   1. 环境变量 UI_BRIDGE_EXE（调用方显式指定）
//   2. profile app.exe（文件存在才算数，支持 %ENV% 展开）
//   3. discovery.extraDirs → discovery.dirNames 匹配固定盘根/一级子目录 → 目录内递归找 exeNames
// 找不到返回 null，由调用方决定报错/继续。
// -----------------------------------------------------------------------------

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const isWin = process.platform === 'win32';
const DRIVE_SCAN_SKIP = new Set(['windows', 'program files', 'program files (x86)', 'users', '$recycle.bin', 'system volume information', 'recovery']);

export function expandEnv(p) {
  if (!p) return p;
  return String(p).replace(/%([A-Za-z0-9_()]+)%/g, (m, name) => process.env[name] || m);
}

export function isFile(p) {
  try { return Boolean(p) && fs.statSync(p).isFile(); } catch { return false; }
}

function safeReaddir(d) {
  try { return fs.readdirSync(d, { withFileTypes: true }); } catch { return []; }
}

export function fixedDrives() {
  if (!isWin) return [os.homedir()];
  const out = [];
  for (let i = 65; i <= 90; i++) {
    const d = String.fromCharCode(i) + ':\\';
    try { if (fs.existsSync(d)) out.push(d); } catch {}
  }
  return out;
}

// 每个固定盘：盘根下的目录 + 一级子目录（够覆盖 "D:\Trae CN"、"D:\ZP\chatglm" 这类安装位）
let _dirIndex = null;
function driveDirIndex() {
  if (_dirIndex) return _dirIndex;
  const idx = [];
  for (const d of fixedDrives()) {
    for (const e of safeReaddir(d)) {
      if (!e.isDirectory()) continue;
      const full = path.join(d, e.name);
      idx.push(full);
      if (DRIVE_SCAN_SKIP.has(e.name.toLowerCase())) continue;
      for (const c of safeReaddir(full)) {
        if (c.isDirectory()) idx.push(path.join(full, c.name));
      }
    }
  }
  _dirIndex = idx;
  return idx;
}

const escapeRe = (s) => String(s).replace(/[.*+?${}()|[\]\\]/g, '\\$&');

// 目录名匹配所有固定盘的候选目录（含 extra 显式目录）
function driveDirsFor(names, extra = []) {
  if (!names || !names.length) return [];
  const re = new RegExp('^(?:' + names.map(escapeRe).join('|') + ')$', 'i');
  const out = [];
  const seen = new Set();
  const add = (p) => {
    if (!p) return;
    const k = String(p).toLowerCase();
    if (!seen.has(k)) { seen.add(k); out.push(p); }
  };
  for (const p of extra) add(p);
  for (const p of driveDirIndex()) if (re.test(path.basename(p))) add(p);
  return out;
}

// 目录内递归找 exeNames（默认深度 2）
function findExeInDir(dir, exeNames, maxDepth) {
  try { if (!fs.statSync(dir).isDirectory()) return null; } catch { return null; }
  const re = new RegExp('^(?:' + exeNames.map(escapeRe).join('|') + ')$', 'i');
  const walk = (d, depth) => {
    for (const e of safeReaddir(d)) {
      const full = path.join(d, e.name);
      if (e.isFile() && re.test(e.name)) return full;
    }
    if (depth <= 0) return null;
    for (const e of safeReaddir(d)) {
      if (e.isDirectory()) {
        const hit = walk(path.join(d, e.name), depth - 1);
        if (hit) return hit;
      }
    }
    return null;
  };
  return walk(dir, maxDepth);
}

/**
 * 按 profile 的 app（含 app.exe / app.discovery）解析桌面端 exe 路径。
 * @param {object} opts { exe, discovery, envName?, log? }
 * @returns {string|null} 绝对路径或 null
 */
export function resolveAppExe({ exe, discovery, envName = 'UI_BRIDGE_EXE', log } = {}) {
  const say = (...a) => { try { log && log(...a); } catch {} };
  // 1) 显式环境变量
  const envExe = expandEnv(process.env[envName] || '');
  if (isFile(envExe)) { say(`[discovery] 用 ${envName} 指定的 exe：${envExe}`); return envExe; }
  // 2) profile 里写好的 exe（存在才采用；支持 %ENV% 展开）
  const pExe = expandEnv(exe || '');
  if (isFile(pExe)) return pExe;
  if (!discovery) return null;
  const exeNames = (discovery.exeNames || []).map(String).filter(Boolean);
  if (!exeNames.length) return null;
  const maxDepth = Number.isFinite(discovery.maxDepth) ? discovery.maxDepth : 2;
  // 3) 显式候选目录（%ENV% 展开）
  const extraDirs = (discovery.extraDirs || []).map((d) => expandEnv(d)).filter(Boolean);
  for (const d of extraDirs) {
    const hit = findExeInDir(d, exeNames, maxDepth);
    if (hit) { say(`[discovery] 在候选目录找到 exe：${hit}`); return hit; }
  }
  // 4) 目录名匹配固定盘根/一级子目录
  const dirs = driveDirsFor(discovery.dirNames || [], []);
  for (const d of dirs) {
    const hit = findExeInDir(d, exeNames, maxDepth);
    if (hit) { say(`[discovery] 在安装目录找到 exe：${hit}`); return hit; }
  }
  return null;
}
