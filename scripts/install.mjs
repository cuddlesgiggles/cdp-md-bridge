#!/usr/bin/env node
// -----------------------------------------------------------------------------
// 安装器：把通用 CDP UI 桥 + Markdown 回执插件按 profile 安装到目标目录，
// 可选写入 T3 Code 的 settings.json（providerInstances）完成注册。
// -----------------------------------------------------------------------------
// 用法：
//   node install.mjs --profile profiles/zhipu.json --t3-dir "E:/T3Code" --register
//   node install.mjs --profile profiles/zhipu.json --out "D:/my-bridges"
//   node install.mjs --unregister --t3-dir "E:/T3Code" --provider-id zhipu
// 选项：
//   --profile <path|name>   profile 文件路径，或 profiles/ 下的名字（如 zhipu）
//   --out <dir>             安装目录（默认：<t3-dir>/bridges，否则 ./ui-bridges）
//   --t3-dir <dir>          T3 Code 目录（含 home/userdata/settings.json）
//   --register              写入 T3 Code settings.json 的 providerInstances
//   --unregister            从 settings.json 移除该 provider
//   --provider-id <id>      覆盖 profile.id 作为 T3 provider 实例 id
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

function parseArgs(argv) {
  const out = { host: '127.0.0.1' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--profile') out.profile = argv[++i];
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

function resolveProfilePath(input) {
  if (!input) return null;
  const candidates = [
    path.resolve(process.cwd(), input),
    path.resolve(SKILL_ROOT, input),
    path.resolve(SKILL_ROOT, 'profiles', input),
    path.resolve(SKILL_ROOT, 'profiles', input.endsWith('.json') ? input : input + '.json'),
  ];
  for (const c of candidates) {
    try { if (fs.statSync(c).isFile()) return c; } catch {}
  }
  return null;
}

function stripMeta(profile) {
  const p = JSON.parse(JSON.stringify(profile));
  delete p._probe;
  delete p._notes;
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
  if (p.app && p.app.mode !== 'attach' && !p.app.exe && !(p.app.discovery && (p.app.discovery.exeNames || []).length)) warns.push('app.mode 为 spawn 但未填 app.exe 且无 app.discovery（需手动编辑 profile.json 或设置环境变量 UI_BRIDGE_EXE）');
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

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || (!args.profile && !args.unregister)) {
    process.stdout.write(
      'Usage:\n' +
      '  node install.mjs --profile <path|name> [--out <dir>] [--t3-dir <T3Dir>] [--register] [--provider-id <id>] [--node <exe>] [--dry-run]\n' +
      '  node install.mjs --unregister --t3-dir <T3Dir> --provider-id <id>\n' +
      'Profiles: ' + fs.readdirSync(path.join(SKILL_ROOT, 'profiles')).filter((f) => f.endsWith('.json')).join(', ') + '\n'
    );
    return;
  }

  // ---- unregister ----
  if (args.unregister) {
    if (!args.t3Dir) {
      const found = detectT3Dir();
      if (found) args.t3Dir = found;
    }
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

  // ---- install ----
  // 未指定 --t3-dir 时自动探测（固定盘根/一级子目录找 T3Code）
  if (!args.t3Dir) {
    const found = detectT3Dir();
    if (found) {
      args.t3Dir = found;
      process.stdout.write(`[t3-dir] 未指定 --t3-dir，已自动定位 T3 Code：${found}\n`);
    }
  }

  const profilePath = resolveProfilePath(args.profile);
  if (!profilePath) {
    process.stderr.write(`找不到 profile：${args.profile}（可选：${fs.readdirSync(path.join(SKILL_ROOT, 'profiles')).join(', ')}）\n`);
    process.exitCode = 1;
    return;
  }
  const rawProfile = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
  const profile = stripMeta(rawProfile);
  const id = sanitizeId(args.providerId || profile.id);
  profile.id = id;

  // 安装时即按 discovery 解析应用 exe 并写入部署的 profile.json（运行时桥内还有一次兜底发现）
  if (profile.app && profile.app.mode !== 'attach') {
    const resolved = resolveAppExe({ exe: profile.app.exe, discovery: profile.app.discovery });
    if (resolved) {
      profile.app.exe = toFwd(resolved);
      process.stdout.write(`[app] 已定位 ${profile.displayName || id} 桌面端：${resolved}\n`);
    } else if (!(profile.app.discovery && (profile.app.discovery.exeNames || []).length)) {
      warns.push(`未找到应用 exe 且无 discovery 规则：请在 profile.json 填 app.exe（当前 ${profile.app.exe || '空'}）`);
    }
  }

  const { errs, warns } = validateProfile(profile);
  if (errs.length) {
    process.stderr.write('profile 校验失败：\n- ' + errs.join('\n- ') + '\n');
    process.exitCode = 1;
    return;
  }

  const outDir = args.out
    ? path.resolve(args.out)
    : args.t3Dir
      ? path.join(path.resolve(args.t3Dir), 'bridges')
      : path.resolve(process.cwd(), 'ui-bridges');
  const targetDir = path.join(outDir, `${id}-ui`);
  const bridgePath = path.join(targetDir, 'bridge.mjs');
  const readerPath = path.join(targetDir, 'md-reader.mjs');
  const discoveryPath = path.join(targetDir, 'app-discovery.mjs');
  const profileOut = path.join(targetDir, 'profile.json');

  const plan = {
    profile: toFwd(profilePath),
    providerId: id,
    targetDir: toFwd(targetDir),
    files: [toFwd(bridgePath), toFwd(readerPath), toFwd(discoveryPath), toFwd(profileOut)],
    register: Boolean(args.register),
    t3Dir: args.t3Dir ? toFwd(args.t3Dir) : null,
    warnings: warns,
  };

  if (args.dryRun) {
    process.stdout.write(JSON.stringify({ dryRun: true, plan }, null, 2) + '\n');
    return;
  }

  fs.mkdirSync(targetDir, { recursive: true });
  const tplDir = path.join(__dirname, 'templates');
  fs.copyFileSync(path.join(tplDir, 'cdp-acp-bridge.mjs'), bridgePath);
  fs.copyFileSync(path.join(tplDir, 'md-reader.mjs'), readerPath);
  fs.copyFileSync(path.join(tplDir, 'app-discovery.mjs'), discoveryPath);
  fs.writeFileSync(profileOut, JSON.stringify(profile, null, 2) + '\n', 'utf8');

  let registered = null;
  if (args.register) {
    if (!args.t3Dir) {
      process.stderr.write('--register 需要同时提供 --t3-dir\n');
      process.exitCode = 1;
      return;
    }
    const sp = settingsPathOf(args.t3Dir);
    if (!fs.existsSync(sp)) {
      process.stderr.write('找不到 T3 Code settings.json：' + sp + '\n');
      process.exitCode = 1;
      return;
    }
    const settings = JSON.parse(fs.readFileSync(sp, 'utf8'));
    const instances = settings.providerInstances || {};
    const runtimeNode = path.join(path.resolve(args.t3Dir), 'runtime', 'node.exe');
    const nodeExe = args.node || (fs.existsSync(runtimeNode) ? runtimeNode : process.execPath);
    const backup = sp + '.bak-ui-md-bridge-' + Date.now();
    fs.copyFileSync(sp, backup);
    instances[id] = {
      driver: 'acpRegistry',
      displayName: profile.displayName || id,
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
    settings.providerInstances = instances;
    fs.writeFileSync(sp, JSON.stringify(settings, null, 2) + '\n', 'utf8');
    registered = {
      providerId: id,
      displayName: profile.displayName || id,
      settingsPath: toFwd(sp),
      backup: toFwd(backup),
      commandPath: toFwd(nodeExe),
      commandArgs: [toFwd(bridgePath)],
    };
  }

  process.stdout.write(JSON.stringify({
    ok: true,
    providerId: id,
    targetDir: toFwd(targetDir),
    files: plan.files,
    registered,
    warnings: warns,
    next: args.register
      ? `重启 T3 Code 后，在模型选择器中选择「${profile.displayName || id}」；若桌面端未登录，请先登录。`
      : `如需手动注册到 T3 Code：在 home/userdata/settings.json 的 providerInstances 中加入 ${id} 的 acpRegistry 条目（commandPath 用 node，commandArgs 指向 ${toFwd(bridgePath)}），或重跑本命令并加 --register --t3-dir <T3Dir>。`,
  }, null, 2) + '\n');
}

main();
