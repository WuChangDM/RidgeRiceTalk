#!/usr/bin/env node
/*
 * M3 离线注入/确定性 harness CLI（test-only，引擎级）。
 *
 * 直接调用 native-screenshare 的 `naeOfflineRun`（需 `RRT_NAE_TEST=1`），
 * 把 mic/ref 两路 48k mono 16-bit WAV 按 10ms 帧喂给与真机采集同一套
 * ApmChain（process_render → process）与 Timebase 合成序列，落 tap 四件
 * （mic_raw.wav / apm_out.wav / render_ref.wav / evt.json）与 meta.json。
 *
 * 用法（与 tester A2 规格 v1.2 对齐）：
 *   node scripts/nae-offline-run.mjs --mic <mic_raw.wav> --ref <render_ref.wav> --out <dir>
 *     [--ns off|low|moderate|high|veryhigh] [--agc off|adaptive] [--bypass]
 *     [--aec-ref r2|off] [--ref-plan contiguous|gapEvery|late|missing]
 *     [--gap-every-ms 500] [--gap-frames 5] [--late-ms 50]
 *     [--missing-start-ms 20000] [--missing-ms 500]
 *     [--no-tap] [--determinism] [--run-id <id>] [--node <path>]
 *
 * 退出码：0 成功；2 .node/导出/入参错误；1 运行失败或产物校验失败。
 */
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const DEFAULT_NODE = path.join(REPO, 'native-screenshare', 'native_screenshare.win32-x64-msvc.node');

function usage(exitCode) {
  const text = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(2, 24).join('\n');
  console.error(text);
  process.exit(exitCode);
}

function parseArgs(argv) {
  const out = { argv };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--mic': out.mic = argv[++i]; break;
      case '--ref': out.ref = argv[++i]; break;
      case '--out': out.out = argv[++i]; break;
      case '--ns': out.ns = argv[++i]; break;
      case '--agc': out.agc = argv[++i]; break;
      case '--bypass': out.bypass = true; break;
      case '--aec-ref': out.aecRef = argv[++i]; break;
      case '--ref-plan': out.refPlan = argv[++i]; break;
      case '--gap-every-ms': out.gapEveryMs = Number(argv[++i]); break;
      case '--gap-frames': out.gapFrames = Number(argv[++i]); break;
      case '--late-ms': out.lateMs = Number(argv[++i]); break;
      case '--missing-start-ms': out.missingStartMs = Number(argv[++i]); break;
      case '--missing-ms': out.missingMs = Number(argv[++i]); break;
      case '--no-tap': out.tap = false; break;
      case '--determinism': out.determinism = true; break;
      case '--run-id': out.runId = argv[++i]; break;
      case '--node': out.nodePath = argv[++i]; break;
      case '--no-verify': out.verify = false; break;
      case '-h': case '--help': usage(0); break;
      default:
        console.error(`未知参数: ${a}`);
        usage(2);
    }
  }
  return out;
}

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function wavDurationMs(p) {
  // 仅解析 RIFF/fmt/data 基本字段（PCM16 48k mono）
  const b = fs.readFileSync(p);
  if (b.length < 44 || b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error(`${p} 不是 RIFF/WAVE`);
  }
  let off = 12;
  let dataLen = null;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4);
    const len = b.readUInt32LE(off + 4);
    if (id === 'data') {
      dataLen = len;
      break;
    }
    off += 8 + len + (len % 2);
  }
  if (dataLen == null) throw new Error(`${p} 缺 data chunk`);
  return { bytes: b.length, dataBytes: dataLen, durationMs: Math.round((dataLen / 2 / 48000) * 1000) };
}

function verifyArtifacts(outDir, tap) {
  const problems = [];
  if (!tap) return problems;
  const names = ['mic_raw.wav', 'apm_out.wav', 'render_ref.wav', 'evt.json'];
  for (const n of names) {
    if (!fs.existsSync(path.join(outDir, n))) problems.push(`缺产物 ${n}`);
  }
  if (problems.length) return problems;
  const mic = wavDurationMs(path.join(outDir, 'mic_raw.wav'));
  const apm = wavDurationMs(path.join(outDir, 'apm_out.wav'));
  const ref = wavDurationMs(path.join(outDir, 'render_ref.wav'));
  if (mic.dataBytes !== apm.dataBytes) problems.push(`mic/apm 长度不一致: ${mic.dataBytes} vs ${apm.dataBytes}`);
  if (mic.dataBytes !== ref.dataBytes) problems.push(`mic/ref 长度不一致: ${mic.dataBytes} vs ${ref.dataBytes}`);
  const evt = JSON.parse(fs.readFileSync(path.join(outDir, 'evt.json'), 'utf8'));
  const expectEvt = Math.floor(mic.durationMs / 100) + 1;
  if (!Array.isArray(evt.events) || evt.events.length !== expectEvt) {
    problems.push(`evt 条数 ${evt.events && evt.events.length} != ${expectEvt}`);
  }
  // evt.summary 键（offline.rs 契约）：6 个 ref* + delay/drift P50/P95 + renderMixOk + reason
  for (const k of ['refFrames', 'refGapFrames', 'refLateFrames', 'refDelayP50Ms', 'refDelayP95Ms', 'refDriftP50Ms', 'refDriftP95Ms', 'refResyncs']) {
    if (!evt.summary || typeof evt.summary[k] !== 'number') problems.push(`evt.summary 缺 ${k}`);
  }
  if (!evt.summary || typeof evt.summary.renderMixOk !== 'boolean') problems.push('evt.summary 缺 renderMixOk(boolean)');
  if (typeof (evt.summary || {}).reason !== 'string') problems.push('evt.summary 缺 reason');
  return problems;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.mic || !args.out) usage(2);
  if (!fs.existsSync(args.mic)) {
    console.error(`mic 文件不存在: ${args.mic}`);
    process.exit(2);
  }
  const nodePath = path.resolve(args.nodePath || DEFAULT_NODE);
  if (!fs.existsSync(nodePath)) {
    console.error(`.node 不存在: ${nodePath}（先 node scripts/build-native-screenshare.mjs）`);
    process.exit(2);
  }
  process.env.RRT_NAE_TEST = '1';
  // meta.json 溯源字段：.node sha256 与构建时 git HEAD（offline.rs 读这两个 env）
  process.env.RRT_NAE_NODE_SHA256 = sha256File(nodePath);
  try {
    process.env.RRT_NAE_HEAD = execSync('git rev-parse HEAD', { cwd: REPO, encoding: 'utf8' }).trim();
  } catch {
    delete process.env.RRT_NAE_HEAD;
  }

  let native;
  try {
    native = require(nodePath);
  } catch (e) {
    console.error(`加载 .node 失败: ${e && e.message}`);
    process.exit(2);
  }
  if (typeof native.naeOfflineRun !== 'function') {
    console.error('当前 .node 无 naeOfflineRun 导出（需 M3 候选构建）');
    process.exit(2);
  }
  const probe = typeof native.naeProbe === 'function' ? native.naeProbe() : null;

  const opts = {
    micPath: path.resolve(args.mic),
    refPath: args.ref ? path.resolve(args.ref) : undefined,
    outDir: path.resolve(args.out),
    ns: args.ns,
    agc: args.agc,
    bypassApm: Boolean(args.bypass),
    aecRef: args.aecRef,
    tap: args.tap !== false,
    refPlan: args.refPlan || 'contiguous',
    gapEveryMs: args.gapEveryMs,
    gapFrames: args.gapFrames,
    lateMs: args.lateMs,
    missingStartMs: args.missingStartMs,
    missingMs: args.missingMs,
    determinismCheck: Boolean(args.determinism),
    runId: args.runId,
  };
  for (const k of Object.keys(opts)) if (opts[k] === undefined) delete opts[k];

  const started = Date.now();
  let res;
  try {
    res = native.naeOfflineRun(opts);
  } catch (e) {
    console.error(`naeOfflineRun 失败: ${e && (e.message || e)}`);
    process.exit(1);
  }
  const elapsedMs = Date.now() - started;
  const problems = verifyArtifacts(opts.outDir, opts.tap !== false);
  const metrics = {
    elapsedMs,
    testMode: probe ? Boolean(probe.testMode) : null,
    outDir: opts.outDir,
    micSha256: sha256File(opts.micPath),
    refSha256: args.ref && fs.existsSync(args.ref) ? sha256File(args.ref) : null,
    apmOutSha256: opts.tap !== false && fs.existsSync(path.join(opts.outDir, 'apm_out.wav'))
      ? sha256File(path.join(opts.outDir, 'apm_out.wav'))
      : null,
    problems,
  };
  process.stdout.write(JSON.stringify({ ok: problems.length === 0, result: res, checks: metrics }, null, 2) + '\n');
  if (problems.length) process.exit(1);
}

main();
