#!/usr/bin/env node
// 用 Edge headless 把 docs/comparison.html 渲染成前后对比示意图（PNG）
// 运行：node docs/build-screenshots.mjs
// 输出：docs/screenshots/{before,after,comparison}.png

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const htmlPath = path.join(__dirname, 'comparison.html');
const outDir = path.join(__dirname, 'screenshots');
fs.mkdirSync(outDir, { recursive: true });

function findEdge() {
  const cands = [
    process.env.EDGE_PATH,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ].filter(Boolean);
  for (const c of cands) { try { if (fs.statSync(c).isFile()) return c; } catch {} }
  return null;
}

const shots = [
  { view: 'before', file: 'before.png', width: 780, height: 1060 },
  { view: 'after', file: 'after.png', width: 780, height: 1060 },
  { view: 'both', file: 'comparison.png', width: 1560, height: 1060 },
];

const edge = findEdge();
if (!edge) {
  process.stderr.write('找不到 msedge.exe，可用环境变量 EDGE_PATH 指定\n');
  process.exit(1);
}

const baseUrl = pathToFileURL(htmlPath).href;
for (const s of shots) {
  const out = path.join(outDir, s.file);
  const url = `${baseUrl}?view=${s.view}`;
  await execFileAsync(edge, [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--force-device-scale-factor=2',
    `--window-size=${s.width},${s.height}`,
    `--screenshot=${out}`,
    url,
  ], { timeout: 60000 });
  const stat = fs.statSync(out);
  process.stdout.write(`${s.file}: ${stat.size} bytes\n`);
}
