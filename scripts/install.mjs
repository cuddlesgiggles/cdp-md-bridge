#!/usr/bin/env node
// -----------------------------------------------------------------------------
// 安装器：把通用 CDP UI 桥 + Markdown 回执插件按 profile 安装到目标目录，
// 可选写入 T3 Code 的 settings.json（providerInstances）完成注册。
// -----------------------------------------------------------------------------
// 用法（通用：不带 --profile 时自动检测本机已安装的应用并全部安装）：
//   node install.mjs --register                       # 自动识别本机应用，安装并注册全部
//   node install.mjs --all --register                 # 同上（显式写法）
//   node install.mjs --list                           # 列出内置 profile 及本机检测结果
//   node install.mjs --profile zhipu --register       # 只装某一个
//   node install.mjs --profile zhipu,traecn --register # 装多个
//   node install.mjs --profile ./my-app.profile.json --register  # 装自定义新应用
//   node install.mjs --unregister --provider-id zhipu            # 从 T3 移除
// 选项：
//   --profile <a,b|path>    profile 文件名（profiles/ 下）、profile id 或 JSON 路径，逗号分隔；省略=全部
//   --all                   安装所有内置 profile 中本机已检测到的应用
//   --list                  只列出 profile 与本机检测结果，不安装
//   --out <dir>             安装目录（默认：<t3-dir>/bridges，否则 ./ui-bridges）
//   --t3-dir <dir>          T3 Code 目录（含 home/userdata/settings.json；省略=自动探测）
//   --register              写入 T3 Code settings.json 的 providerInstances
//   --unregister            从 settings.json 移除该 provider
//   --provider-id <id>      覆盖 profile.id 作为 T3 provider 实例 id（仅单 profile）
//   --node <exe>            注册时使用的 node 可执行文件（默认 T3 runtime/node.exe 或当前 node）
//   --dry-run               只打印计划，不写文件
//   --force                 覆盖已存在的目标目录文件（默认也覆盖）
// -----------------------------------------------------------------------------

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAppExe, fixedDrives } from './templates/app-discovery.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SKILL_ROOT = path.resolve(__dirname, '..');
const PROFILES_DIR = path.join(SKILL_ROOT, 'profiles');
const TPL_DIR = path.join(__dirname, 'templates');

function parseArgs(argv) {
  const out = { host: '127.0.0.1' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--profile') out.profile = argv[++i];
    else if (a === '--all') out.all = true;
    else if (a === '--list') out.list = true;
    else if (a === '--out') out.out = argv[++i];
    else if (a === '--t3-dir') out.t3Dir = argv[++i];
    else if (a === '--register') out.register = true;
    else if (a === '--unregister') out.unregister = true;
    else if (a === '--provider-id') out.providerId = argv[++i];
    else if (a === '--node') out.node = argv[++i];
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--force') out.force = true;
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

function toFwd(p) { return String(p || '').replace(/\\/g, '/'); }
function sanitizeId(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'ui-app'; }

function bundledProfileFiles() {
  try {
    return fs.readdirSync(PROFILES_DIR)
      .filter((f) => f.endsWith('.json') && !f.startsWith('_'))
      .sort()
      .map((f) => path.join(PROFILES_DIR, f));
  } catch { return []; }
}

// 按文件名 / profile id / 路径 解析
function resolveProfilePath(input) {
  if (!input) return null;
  const candidates = [
    path.resolve(process.cwd(), input),
    path.resolve(SKILL_ROOT, input),
    path.resolve(PROFILES_DIR, input),
    path.resolve(PROFILES_DIR, input.endsWith('.json') ? input : input + '.json'),
  ];
  for (const c of candidates) {
    try { if (fs.statSync(c).isFile()) return c; } catch {}
  }
  // 再按 profile.id 匹配
  const want = sanitizeId(input.replace(/\.json$/i, ''));
  for (const f of bundledProfileFiles()) {
    try {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (sanitizeId(j.id) === want) return f;
    } catch {}
  }
  return null;
}

function stripMeta(profile) {
  const p = JSON.parse(JSON.stringify(profile));
  delete p._probe;
  delete p._notes;
  delete p._status;
  delete p._comment_exe;
  return p;
}

function validateProfile(p) {
  const errs = [];
  const warns = [];
  if (!p || typeof p !== 'object') errs.push('profile 不是 JSON 对象');
  if (!p.id) errs.push('缺少 id');
  const sel = p.selectors || {};
  if (!sel.input) errs.push('缺少 selectors.input');
  if (!sel.sendButton) warns.push('缺少 selectors.sendButton，桥接器将使用默认 button[type="submit"]');
  if (!sel.markdownBody) warns.push('缺少 selectors.markdownBody，桥接器将使用默认 .markdown-body');
  if (p.app && p.app.mode !== 'attach' && !p.app.exe && !(p.app.discovery && (p.app.discovery.exeNames || []).length)) {
    warns.push('app.mode 为 spawn 但未填 app.exe 且无 app.discovery（需手动编辑 profile.json 或设置环境变量 UI_BRIDGE_EXE）');
  }
  return { errs, warns };
}

function settingsPathOf(t3Dir) {
  return path.join(t3Dir, 'home', 'userdata', 'settings.json');
}

// 未提供 --t3-dir 时，在所有固定盘根/一级子目录里找名为 T3Code/T3 Code 且含 home/userdata/settings.json 的目录
function detectT3Dir() {
  const re = /^(t3 ?code)$/i;
  for (const drive of fixedDrives()) {
    const candidates = [drive];
    try { for (const e of fs.readdirSync(drive, { withFileTypes: true })) if (e.isDirectory()) candidates.push(path.join(drive, e.name)); } catch {}
    for (const c of candidates) {
      if (!re.test(path.basename(c))) continue;
      if (fs.existsSync(settingsPathOf(c))) return c;
    }
  }
  return null;
}

// 解析单个 profile 的应用 exe（attach 模式不需要）
function resolveProfileApp(profile) {
  if (!profile.app || profile.app.mode === 'attach') return { exe: null, found: true };
  const resolved = resolveAppExe({ exe: profile.app.exe, discovery: profile.app.discovery });
  if (resolved) { profile.app.exe = toFwd(resolved); return { exe: toFwd(resolved), found: true }; }
  return { exe: null, found: false };
}

function describeSearch(profile) {
  const d = (profile.app && profile.app.discovery) || {};
  const names = (d.exeNames || []).join(', ') || '(未配置 discovery)';
  return `未检测到 ${profile.displayName || profile.id}（已按 exeNames=[${names}] 搜索常用目录与固定盘；如装在自定义目录，请设置 UI_BRIDGE_EXE 或手动填 app.exe）`;
}

function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    process.stdout.write(
      'Usage:\n' +
      '  node install.mjs [--all | --profile <name[,name...]|path>] [--out <dir>] [--t3-dir <T3Dir>] [--register] [--dry-run]\n' +
      '  node install.mjs --list\n' +
      '  node install.mjs --unregister [--t3-dir <T3Dir>] --provider-id <id>\n' +
      '省略 --profile/--all 时：自动检测本机已安装的应用并全部安装。\n' +
      'Profiles: ' + fs.readdirSync(PROFILES_DIR).filter((f) => f.endsWith('.json')).join(', ') + '\n'
    );
    return;
  }

  // ---- 自动探测 T3 目录 ----
  let t3DirAuto = false;
  if (!args.t3Dir) {
    const found = detectT3Dir();
    if (found) { args.t3Dir = found; t3DirAuto = true; }
  }

  // ---- --list：列出 profile 与本机检测结果 ----
  if (args.list) {
    const rows = bundledProfileFiles().map((f) => {
      const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
      const p = stripMeta(raw);
      const r = resolveProfileApp(p);
      return {
        file: path.basename(f),
        id: p.id,
        displayName: p.displayName || p.id,
        mode: (p.app && p.app.mode) || 'spawn',
        detected: r.found,
        exe: r.exe || null,
      };
    });
    process.stdout.write(JSON.stringify({
      t3Dir: args.t3Dir ? toFwd(args.t3Dir) : null,
      t3DirAuto,
      profiles: rows,
    }, null, 2) + '\n');
    return;
  }

  // ---- unregister ----
  if (args.unregister) {
    if (!args.t3Dir) { process.stderr.write('--unregister 需要 --t3-dir（或本机存在可自动定位的 T3Code 目录）\n'); process.exitCode = 1; return; }
    const sp = settingsPathOf(args.t3Dir);
    if (!fs.existsSync(sp)) { process.stderr.write('找不到 settings.json：' + sp + '\n'); process.exitCode = 1; return; }
    const pid = sanitizeId(args.providerId || '');
    const settings = JSON.parse(fs.readFileSync(sp, 'utf8'));
    const instances = settings.providerInstances || {};
    if (!instances[pid]) { process.stdout.write(`providerInstances.${pid} 不存在，无需移除\n`); return; }
    if (args.dryRun) { process.stdout.write(`[dry-run] 将从 ${sp} 移除 providerInstances.${pid}\n`); return; }
    const backup = sp + '.bak-ui-md-bridge-' + Date.now();
    fs.copyFileSync(sp, backup);
    delete instances[pid];
    settings.providerInstances = instances;
    fs.writeFileSync(sp, JSON.stringify(settings, null, 2) + '\n', 'utf8');
    process.stdout.write(JSON.stringify({ ok: true, removed: pid, settingsPath: toFwd(sp), backup: toFwd(backup) }, null, 2) + '\n');
    return;
  }

  // ---- 确定要处理的 profile 列表 ----
  const allMode = !args.profile || args.all;
  let profileFiles = [];
  if (args.profile && !args.all) {
    const wanted = String(args.profile).split(',').map((s) => s.trim()).filter(Boolean);
    const missing = [];
    for (const w of wanted) {
      const p = resolveProfilePath(w);
      if (p) profileFiles.push(p); else missing.push(w);
    }
    if (missing.length) {
      process.stderr.write(`找不到 profile：${missing.join(', ')}（可选：${fs.readdirSync(PROFILES_DIR).filter((f) => f.endsWith('.json')).join(', ')}）\n`);
      process.exitCode = 1;
      return;
    }
  } else {
    profileFiles = bundledProfileFiles();
  }
  if (!profileFiles.length) {
    process.stderr.write('profiles/ 下没有可用 profile\n');
    process.exitCode = 1;
    return;
  }

  // ---- 若注册，先校验 T3 settings（避免写了一半才失败）----
  let settings = null;
  let settingsPath = null;
  if (args.register) {
    if (!args.t3Dir) { process.stderr.write('--register 需要 T3 Code 目录：未自动定位到，请加 --t3-dir <T3Dir>\n'); process.exitCode = 1; return; }
    settingsPath = settingsPathOf(args.t3Dir);
    if (!fs.existsSync(settingsPath)) { process.stderr.write('找不到 T3 Code settings.json：' + settingsPath + '\n'); process.exitCode = 1; return; }
    settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  }

  const outDir = args.out
    ? path.resolve(args.out)
    : args.t3Dir
      ? path.join(path.resolve(args.t3Dir), 'bridges')
      : path.resolve(process.cwd(), 'ui-bridges');

  const runtimeNode = args.t3Dir ? path.join(path.resolve(args.t3Dir), 'runtime', 'node.exe') : null;
  const nodeExe = args.node || (runtimeNode && fs.existsSync(runtimeNode) ? runtimeNode : process.execPath);

  const installed = [];
  const skipped = [];
  const failed = [];
  const warnings = [];

  for (const file of profileFiles) {
    let raw;
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
      failed.push({ profile: path.basename(file), error: 'JSON 解析失败: ' + (e && e.message) });
      continue;
    }
    const profile = stripMeta(raw);
    const id = sanitizeId(args.providerId || profile.id);
    profile.id = id;

    const appRes = resolveProfileApp(profile);
    if (!appRes.found) {
      const msg = describeSearch(profile);
      if (allMode) {
        skipped.push({ file: path.basename(file), providerId: id, displayName: profile.displayName || id, reason: msg });
        continue;
      }
      failed.push({ profile: path.basename(file), error: msg });
      continue;
    }
    if (appRes.exe) process.stdout.write(`[app] 已定位 ${profile.displayName || id} 桌面端：${appRes.exe}\n`);

    const { errs, warns } = validateProfile(profile);
    if (errs.length) { failed.push({ profile: path.basename(file), error: errs.join('; ') }); continue; }
    warnings.push(...warns.map((w) => `${id}: ${w}`));

    const targetDir = path.join(outDir, `${id}-ui`);
    const bridgePath = path.join(targetDir, 'bridge.mjs');
    const readerPath = path.join(targetDir, 'md-reader.mjs');
    const discoveryPath = path.join(targetDir, 'app-discovery.mjs');
    const profileOut = path.join(targetDir, 'profile.json');

    if (args.dryRun) {
      installed.push({ file: path.basename(file), providerId: id, displayName: profile.displayName || id, targetDir: toFwd(targetDir), exe: appRes.exe || null, files: [toFwd(bridgePath), toFwd(readerPath), toFwd(discoveryPath), toFwd(profileOut)], dryRun: true });
      continue;
    }

    fs.mkdirSync(targetDir, { recursive: true });
    fs.copyFileSync(path.join(TPL_DIR, 'cdp-acp-bridge.mjs'), bridgePath);
    fs.copyFileSync(path.join(TPL_DIR, 'md-reader.mjs'), readerPath);
    fs.copyFileSync(path.join(TPL_DIR, 'app-discovery.mjs'), discoveryPath);
    fs.writeFileSync(profileOut, JSON.stringify(profile, null, 2) + '\n', 'utf8');

    installed.push({
      file: path.basename(file),
      providerId: id,
      displayName: profile.displayName || id,
      targetDir: toFwd(targetDir),
      exe: appRes.exe || null,
      files: [toFwd(bridgePath), toFwd(readerPath), toFwd(discoveryPath), toFwd(profileOut)],
      warnings: warns,
    });
  }

  // ---- 注册到 T3 Code（所有已安装的 profile 一次写入，单个备份）----
  let registered = null;
  if (args.register && !args.dryRun && installed.length) {
    const backup = settingsPath + '.bak-ui-md-bridge-' + Date.now();
    fs.copyFileSync(settingsPath, backup);
    const instances = settings.providerInstances || {};
    const entries = [];
    for (const it of installed) {
      const bridgePath = path.join(path.resolve(it.targetDir), 'bridge.mjs');
      instances[it.providerId] = {
        driver: 'acpRegistry',
        displayName: it.displayName,
        enabled: true,
        usageAccess: 'allowed',
        config: {
          source: 'local',
          agentId: '',
          commandPath: toFwd(nodeExe),
          commandArgs: [toFwd(bridgePath)],
          authMethodId: '',
          distribution: 'auto',
          customModels: [],
        },
      };
      entries.push({ providerId: it.providerId, displayName: it.displayName, commandPath: toFwd(nodeExe), commandArgs: [toFwd(bridgePath)] });
    }
    settings.providerInstances = instances;
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n', 'utf8');
    registered = {
      settingsPath: toFwd(settingsPath),
      backup: toFwd(backup),
      providers: entries,
    };
  }

  const ok = failed.length === 0 && (allMode || installed.length > 0);
  const output = {
    ok,
    mode: allMode ? 'all' : 'single',
    t3Dir: args.t3Dir ? toFwd(args.t3Dir) : null,
    t3DirAuto,
    outDir: toFwd(outDir),
    installed,
    skipped,
    failed,
    registered,
    warnings,
  };
  if (!allMode && installed.length === 1) {
    Object.assign(output, { providerId: installed[0].providerId, targetDir: installed[0].targetDir, files: installed[0].files });
  }
  if (installed.length) {
    output.next = args.register
      ? `重启 T3 Code 后，在模型选择器中选择已注册的 Provider：${installed.map((i) => i.displayName).join('、')}；若桌面端未登录，请先登录。`
      : `如需注册到 T3 Code：重跑本命令并加 --register（会自动定位 T3Code 目录），或手动在 settings.json 的 providerInstances 中配置。`;
  } else if (skipped.length) {
    output.next = '本机未检测到任何内置 profile 对应的应用；如应用装在自定义目录，可设置 UI_BRIDGE_EXE 指定 exe 后重跑，或先用 probe.mjs 为新应用生成 profile。';
  }
  process.stdout.write(JSON.stringify(output, null, 2) + '\n');
  if (!ok) process.exitCode = 1;
}

main();
