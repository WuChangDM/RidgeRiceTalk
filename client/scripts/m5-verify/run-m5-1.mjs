#!/usr/bin/env node
/**
 * M5-1 连接迁移矩阵运行器（DES M5 设计增量 v1.0 §7）
 *
 * 用法：
 *   node scripts/m5-verify/run-m5-1.mjs --scenario C1 --switch on \
 *     --publisher-cdp 9334 --viewer-cdp 9333 --out <dir> --tag <tag>
 *
 * 设计原则（与 §7.2/§7.3 对齐）：
 * - 每个场景产出一个 `matrix-<scenario>-<tag>.jsonl`：首行 meta，随后 200ms sample，
 *   最后 assert + summary；断言失败不抛异常，写入 failures 供矩阵汇总。
 * - 证据字段：winHead / nodeSha256 / server URL / CDP 端口 / 采样时长 / 数据源。
 * - 无服务端/无实例时输出 ENV-BLOCKED（不伪造 PASS）；离线自检（--selfcheck）
 *   只校验 .node sha、HEAD、CDP 可达性。
 * - 判据 J1–J7 的采样点尽可能用真值：发布端 `voicePublishStats()`/`naeStats()` +
 *   观看端 `RTCPeerConnection.getStats()`；服务端 participant 列表需要 t46 只读接口，
 *   未接入时标记该断言 ENV-BLOCKED。
 */

import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const HERE = path.dirname(fileURLToPath(import.meta.url))
/** repo root = ridgericetalk-win */
const WIN_ROOT = path.resolve(HERE, '..', '..')
/** 根仓（文档/tests 所在） */
const ROOT_REPO = path.resolve(WIN_ROOT, '..')

const DEFAULT_NODE = 'C:/Users/32063/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node.exe'
const SERVER_URL = 'http://t46.sjcmc.cn:21103'
const SCENARIOS = ['C1', 'C2', 'C3', 'C4', 'C5', 'C6']
const SAMPLE_MS = 200

function parseArgs(argv) {
  const out = {
    scenario: 'C1',
    switchMode: 'on',
    publisherCdp: 9334,
    viewerCdp: 9333,
    out: path.join('C:/RiceTalk/tmp/m5', 'out'),
    tag: new Date().toISOString().replace(/[:.]/g, '-'),
    durationMs: 30000,
    selfcheck: false,
    node: '',
    server: SERVER_URL,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => argv[++i]
    switch (a) {
      case '--scenario': out.scenario = next(); break
      case '--switch': out.switchMode = next(); break
      case '--publisher-cdp': out.publisherCdp = Number(next()); break
      case '--viewer-cdp': out.viewerCdp = Number(next()); break
      case '--out': out.out = next(); break
      case '--tag': out.tag = next(); break
      case '--duration-ms': out.durationMs = Number(next()); break
      case '--selfcheck': out.selfcheck = true; break
      case '--node': out.node = next(); break
      case '--server': out.server = next(); break
      case '--help': printHelpAndExit(0); break
      default:
        console.error(`[m5-1] 未知参数: ${a}`)
        printHelpAndExit(2)
    }
  }
  return out
}

function printHelpAndExit(code) {
  console.log(`用法: node scripts/m5-verify/run-m5-1.mjs --scenario <${SCENARIOS.join('|')}> --switch <off|shadow|on> [--publisher-cdp 9334] [--viewer-cdp 9333] [--out DIR] [--tag TAG] [--duration-ms 30000] [--node PATH] [--selfcheck]`)
  process.exit(code)
}

function fail(msg) {
  console.error(`[m5-1] ${msg}`)
  process.exit(2)
}

function nodeExe(a) {
  return a.node || DEFAULT_NODE
}

function gitHead() {
  // 本地构建副本（非 git 仓库）也能取到冻结 HEAD：显式 env 优先，其次真实仓库路径回退。
  const candidates = [process.env.RRT_WIN_ROOT, WIN_ROOT, 'Z:/RIce/RICETALK/ridgericetalk-win', '//Dx4600pro-fb7d/磁盘d/RIce/RICETALK/ridgericetalk-win'].filter(Boolean)
  for (const root of candidates) {
    try {
      return execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    } catch { /* 下一个候选 */ }
  }
  return ''
}

function fileSha256(p) {
  const h = createHash('sha256')
  h.update(fs.readFileSync(p))
  return h.digest('hex')
}

function nodeInfo(a) {
  const p = path.join(WIN_ROOT, 'native-screenshare', 'native_screenshare.win32-x64-msvc.node')
  if (!fs.existsSync(p)) return { path: p, sha256: '', size: 0 }
  const st = fs.statSync(p)
  return { path: p, sha256: fileSha256(p), size: st.size }
}

// ---------- CDP 客户端（无第三方依赖；只用于本机 127.0.0.1 调试端口） ----------
class CdpSession {
  constructor(ws) {
    this.ws = ws
    this.id = 0
    this.pending = new Map()
    this.ws.addEventListener('message', (ev) => {
      let msg
      try { msg = JSON.parse(ev.data) } catch { return }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result)
      }
    })
    this.ws.addEventListener('close', () => {
      for (const { reject } of this.pending.values()) reject(new Error('CDP 连接已关闭'))
      this.pending.clear()
    })
  }

  static async connect(port) {
    const list = await fetchJson(`http://127.0.0.1:${port}/json/list`)
    const page = (list || []).find((t) => t.type === 'page')
    if (!page?.webSocketDebuggerUrl) throw new Error(`CDP 端口 ${port} 没有 page target`)
    const ws = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', () => reject(new Error(`CDP 端口 ${port} 连接失败`)), { once: true })
    })
    return new CdpSession(ws)
  }

  send(method, params = {}) {
    const id = ++this.id
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async eval(expression, timeoutMs = 5000) {
    const t = setTimeout(() => {
      /* 由 CDP 自身超时兜底：这里只防止悬挂 */
    }, timeoutMs)
    try {
      const res = await this.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
        timeout: timeoutMs,
      })
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.text || 'evaluate 异常')
      return res.result?.value
    } finally {
      clearTimeout(t)
    }
  }

  close() {
    try { this.ws.close() } catch { /* ignore */ }
  }
}

async function fetchJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(3000) })
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`)
  return r.json()
}

/** 发布端 renderer 侧麦克风 sender 反证：需要注入 window.__pcs（p3-6 viewer-hook）。 */
const MIC_SENDERS_EXPR = `(() => {
  const pcs = window.__pcs || [];
  let audioSenders = 0, videoSenders = 0;
  for (const pc of pcs) {
    try {
      for (const s of pc.getSenders()) {
        const k = s.track && s.track.kind;
        if (k === 'audio') audioSenders++;
        if (k === 'video') videoSenders++;
      }
    } catch { /* ignore */ }
  }
  return { pcs: pcs.length, audioSenders, videoSenders };
})()`

/** 停止幂等 + 存活：连续 2 次 stop + 未启动 stop 后 CDP 仍可读。 */
const STOP_IDEMPOTENT_EXPR = `(async () => {
  const nv = window.electronAPI && window.electronAPI.nativeVoice;
  if (!nv) return { error: 'electronAPI.nativeVoice 不可用' };
  const t0 = performance.now();
  const errors = [];
  try { await nv.stop(); } catch (e) { errors.push('stop1: ' + String(e && e.message || e)); }
  try { await nv.stop(); } catch (e) { errors.push('stop2: ' + String(e && e.message || e)); }
  let status = null, engineState = null;
  try { status = await nv.getStatus(); } catch (e) { errors.push('getStatus: ' + String(e && e.message || e)); }
  try { const es = await nv.getEngineState?.(); engineState = es?.state ?? null; } catch (e) { errors.push('getEngineState: ' + String(e && e.message || e)); }
  return {
    ok: errors.filter((e) => e.startsWith('stop')).length === 0,
    errors,
    elapsedMs: performance.now() - t0,
    running: !!(status && status.stats && status.stats.running),
    phase: engineState && engineState.phase,
    owner: engineState && engineState.owner,
    switchMode: engineState && engineState.switchMode,
  };
})()`

/** 发布端状态：renderer 侧 IPC 桥（nativeVoice.getStatus）+ 可能的 NaE 统计。 */
const PUB_STATE_EXPR = `(async () => {
  const api = window.electronAPI || (window.require ? null : null);
  if (!api?.nativeVoice) return { error: 'electronAPI.nativeVoice 不可用' };
  try {
    const st = await api.nativeVoice.getStatus();
    let engineState = null;
    try {
      if (typeof api.nativeVoice.getEngineState === 'function') {
        const es = await api.nativeVoice.getEngineState();
        engineState = es?.state ?? null;
      }
    } catch (e) { engineState = { error: String(e && e.message || e) }; }
    return { ok: true, status: st, engineState };
  } catch (e) { return { error: String(e && e.message || e) }; }
})()`

/** 观看端统计：遍历 RTCPeerConnection，累计 inbound-rtp 视频/音频帧与尺寸。 */
const VIEWER_STATS_EXPR = `(async () => {
  const pcs = window.__pcs || [];
  const out = { pcs: pcs.length, connections: [] };
  for (const pc of pcs) {
    const conn = { state: pc.connectionState, voos: 0, framesDecoded: 0, keyFramesDecoded: 0, width: 0, height: 0, pli: 0, audioFramesDecoded: 0, audioPlayout: 0, ssrc: null };
    try {
      const stats = await pc.getStats();
      stats.forEach((r) => {
        if (r.type === 'inbound-rtp' && r.kind === 'video') {
          conn.framesDecoded = r.framesDecoded || 0;
          conn.keyFramesDecoded = r.keyFramesDecoded || 0;
          conn.width = r.frameWidth || 0; conn.height = r.frameHeight || 0;
          conn.pli = (r.pliCount || 0) + (r.firCount || 0);
          conn.ssrc = r.ssrc || conn.ssrc;
        }
        if (r.type === 'inbound-rtp' && r.kind === 'audio') {
          conn.audioFramesDecoded = r.framesDecoded || 0;
          conn.audioPlayout = r.totalAudioEnergy ? 1 : 0;
        }
      });
    } catch { /* ignore */ }
    out.connections.push(conn);
  }
  return out;
})()`

function summarizePub(raw) {
  const st = raw?.status?.stats || raw?.status || {}
  const es = raw?.engineState || null
  return {
    status: raw?.status?.status ?? st.status ?? null,
    reason: raw?.status?.reason ?? st.reason ?? null,
    running: !!(st.running ?? raw?.status?.running),
    connected: !!(st.connected ?? raw?.status?.connected),
    publishedFrames: st.publishedFrames ?? 0,
    activeEngine: st.activeEngine ?? null,
    activeSource: st.activeSource ?? null,
    naeShadow: st.naeShadow ?? null,
    // M5-1：引擎状态（旧 main 无此桥时为 null，J2 退化为 activeEngine 判定）
    owner: es?.owner ?? null,
    phase: es?.phase ?? null,
    switchMode: es?.switchMode ?? null,
    engineStateError: es?.error ?? null,
  }
}

function summarizeViewer(raw) {
  const conns = raw?.connections || []
  const video = conns.find((c) => c.width > 0 || c.framesDecoded > 0) || conns[0] || null
  return {
    pcs: raw?.pcs ?? 0,
    videoWidth: video?.width ?? 0,
    framesDecoded: video?.framesDecoded ?? 0,
    keyFramesDecoded: video?.keyFramesDecoded ?? 0,
    pli: video?.pli ?? 0,
    audioFramesDecoded: video?.audioFramesDecoded ?? 0,
  }
}

function writeJsonl(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
}

async function selfcheck(a) {
  const node = nodeInfo(a)
  const head = gitHead()
  const rows = [
    {
      type: 'meta',
      schema: 'm5-1.selfcheck.v1',
      ts: new Date().toISOString(),
      winHead: head,
      nodePath: node.path,
      nodeSha256: node.sha256,
      nodeSize: node.size,
      server: a.server,
      dataSource: 'selfcheck',
    },
  ]
  const problems = []
  if (!node.sha256) problems.push('缺少 native-screenshare .node')
  if (!head) problems.push('git HEAD 读取失败')
  for (const [name, port] of [['publisher', a.publisherCdp], ['viewer', a.viewerCdp]]) {
    let ok = false
    try {
      const list = await fetchJson(`http://127.0.0.1:${port}/json/list`)
      ok = Array.isArray(list) && list.length > 0
    } catch { ok = false }
    rows.push({ type: 'assert', case: `selfcheck-${name}-cdp`, pass: ok, expected: `CDP ${port} 可达`, actual: ok ? 'ok' : 'unreachable' })
    if (!ok) problems.push(`${name} CDP ${port} 不可达`)
  }
  rows.push({ type: 'summary', scenario: 'selfcheck', pass: problems.length === 0, failures: problems })
  const file = path.join(a.out, `selfcheck-${a.tag}.jsonl`)
  writeJsonl(file, rows)
  console.log(JSON.stringify({ file, pass: problems.length === 0, problems, nodeSha256: node.sha256, winHead: head }, null, 2))
  return problems.length === 0
}

async function runScenario(a) {
  if (!SCENARIOS.includes(a.scenario)) fail(`未知场景 ${a.scenario}（可选 ${SCENARIOS.join('/')}）`)
  if (!['off', 'shadow', 'on'].includes(a.switchMode)) fail(`未知 switch 模式 ${a.switchMode}`)

  const node = nodeInfo(a)
  const head = gitHead()
  const file = path.join(a.out, `matrix-${a.scenario}-${a.tag}.jsonl`)
  const rows = []
  const failures = []
  const meta = {
    type: 'meta',
    schema: 'm5-1.matrix.v1',
    scenario: a.scenario,
    switch: a.switchMode,
    runId: a.tag,
    ts: new Date().toISOString(),
    winHead: head,
    nodeSha256: node.sha256,
    nodeSize: node.size,
    server: a.server,
    publisherCdp: a.publisherCdp,
    viewerCdp: a.viewerCdp,
    durationMs: a.durationMs,
    sampleMs: SAMPLE_MS,
    dataSource: process.env.RRT_M5_DATA_SOURCE || 'real-package',
    accounts: { publisher: 'testa', viewer: 'testb' },
  }
  rows.push(meta)

  let pub = null
  let view = null
  try {
    pub = await CdpSession.connect(a.publisherCdp)
  } catch (e) {
    rows.push({ type: 'assert', case: `${a.scenario}-env-publisher-cdp`, pass: false, expected: '发布端 CDP 可达', actual: String(e.message) })
    failures.push(`发布端 CDP 不可达: ${e.message}`)
  }
  try {
    view = await CdpSession.connect(a.viewerCdp)
  } catch (e) {
    rows.push({ type: 'assert', case: `${a.scenario}-env-viewer-cdp`, pass: false, expected: '观看端 CDP 可达', actual: String(e.message) })
    failures.push(`观看端 CDP 不可达: ${e.message}`)
  }

  if (!pub || !view) {
    // ENV-BLOCKED：如实记录，不伪造 PASS
    rows.push({ type: 'assert', case: `${a.scenario}-env`, pass: false, expected: '双实例 CDP 可达', actual: 'blocked' })
    rows.push({ type: 'summary', scenario: a.scenario, pass: false, envBlocked: true, failures })
    writeJsonl(file, rows)
    console.log(JSON.stringify({ file, scenario: a.scenario, pass: false, envBlocked: true, failures }, null, 2))
    return false
  }

  const start = Date.now()
  let sampleCount = 0
  const samples = []
  let firstActiveTs = null
  let firstVideoTs = null
  let lastFrames = 0
  let lastKey = 0

  // 前置：发布端必须已在语音房间；观看端 PC 仅 C2（共享）必需，其余场景允许 0（静音/off 路径不依赖视频）。
  try {
    const inVoice = await pub.eval(`!!document.querySelector('[aria-label="断开连接"]')`)
    const viewerRaw = await view.eval(VIEWER_STATS_EXPR)
    const viewerPcs = viewerRaw?.pcs ?? 0
    const needViewerPc = a.scenario === 'C2'
    const preOk = !!inVoice && (!needViewerPc || viewerPcs > 0)
    rows.push({ type: 'assert', case: `${a.scenario}-precondition`, pass: preOk, expected: needViewerPc ? '发布端在语音房间且观看端有 PC' : '发布端在语音房间（观看端 PC 可选）', actual: { inVoice: !!inVoice, viewerPcs, needViewerPc }, evidence: 'dom/rtc' })
    if (!preOk) {
      rows.push({ type: 'assert', case: `${a.scenario}-env`, pass: false, expected: '双实例已登录本地兜底服务端并进房', actual: 'blocked', envBlocked: true })
      rows.push({ type: 'summary', scenario: a.scenario, pass: false, envBlocked: true, failures: [], blocked: ['发布端未在语音房间（服务端/账号/进房不可用）'], samples: 0 })
      writeJsonl(file, rows)
      console.log(JSON.stringify({ file, scenario: a.scenario, pass: false, envBlocked: true, reason: 'publisher-not-in-room' }, null, 2))
      pub?.close()
      view?.close()
      return false
    }
  } catch (e) {
    rows.push({ type: 'summary', scenario: a.scenario, pass: false, envBlocked: true, failures: [], blocked: [`前置探测失败: ${e.message}`], samples: 0 })
    writeJsonl(file, rows)
    console.log(JSON.stringify({ file, scenario: a.scenario, pass: false, envBlocked: true, reason: e.message }, null, 2))
    pub?.close()
    view?.close()
    return false
  }

  try {
    // M5-1a：off/shadow 前置只做只读观察（不做 stop——1a 尚未实现「off 即抑制 legacy 会话」，
    // 该抑制属于 1b/接线；1a 只验证 owner/switchMode 判定与「无 NAE 发布」不变量）。
    if (a.switchMode !== 'on') {
      try {
        const pre = await pub.eval(`(async () => {
          const nv = window.electronAPI?.nativeVoice;
          if (!nv) return { error: 'no-nativeVoice' };
          const st = typeof nv.getStatus === 'function' ? await nv.getStatus() : null;
          return { running: !!(st?.stats?.running), activeEngine: st?.stats?.activeEngine ?? null, switchOn: !!st?.state?.switchOn };
        })()`)
        rows.push({ type: 'assert', case: `${a.scenario}-setup-observe`, pass: true, expected: '只读观察（1a 不抑制 legacy 会话）', actual: pre })
      } catch (e) {
        rows.push({ type: 'assert', case: `${a.scenario}-setup-observe`, pass: false, expected: '只读观察', actual: String(e.message) })
      }
    }
    // 场景统一前置：发布端进入语音频道（若未在房），
    // 详细起共享/断线/设备切换由各场景注入（C2/C3/C4 见 TODO）。
    while (Date.now() - start < a.durationMs) {
      const ts = Date.now()
      let pubState = null
      let viewState = null
      try {
        const raw = await pub.eval(PUB_STATE_EXPR)
        pubState = summarizePub(raw)
      } catch (e) {
        pubState = { error: String(e.message) }
      }
      try {
        const raw = await view.eval(VIEWER_STATS_EXPR)
        viewState = summarizeViewer(raw)
      } catch (e) {
        viewState = { error: String(e.message) }
      }

      // 采样断言（J4/J6/J5 的可观测部分）
      if (pubState?.status === 'active' && firstActiveTs === null) firstActiveTs = ts
      if (viewState?.videoWidth > 0 && firstVideoTs === null) firstVideoTs = ts
      const framesAdvancing = (viewState?.framesDecoded ?? 0) > lastFrames
      lastFrames = viewState?.framesDecoded ?? lastFrames
      const keyAdvancing = (viewState?.keyFramesDecoded ?? 0) > lastKey
      lastKey = viewState?.keyFramesDecoded ?? lastKey

      const sample = {
        type: 'sample',
        ts,
        scenario: a.scenario,
        publisher: pubState,
        viewer: viewState,
        framesAdvancing,
        keyAdvancing,
      }
      samples.push(sample)
      rows.push(sample)
      sampleCount++

      await new Promise((r) => setTimeout(r, SAMPLE_MS))
    }
  } finally {
    // CDP 连接保持到断言阶段结束：J2b 走 pub.eval，提前 close 会让 send 静默悬挂。
  }

  // ------- 断言（J1–J7 可观测子集；服务端 participant 需 t46 只读接口，未接入标 ENV-BLOCKED） -------
  const activeSamples = samples.filter((s) => s.publisher?.status === 'active')
  const naeSamples = samples.filter((s) => s.publisher?.activeEngine === 'nae')
  const rendererSamples = samples.filter((s) => s.publisher?.activeEngine === 'none')
  const lastSample = samples[samples.length - 1] || {}
  // 采样为 0 时不得判 PASS（前置耗时耗尽窗口是环境问题，不是通过）。
  const noSamples = samples.length === 0
  if (noSamples) failures.push(`${a.scenario}-J0: 0 样本（采样窗口被前置耗时耗尽）`)

  const assert = (id, pass, expected, actual, evidence, envBlocked = false) => {
    const row = { type: 'assert', case: `${a.scenario}-${id}`, pass, expected, actual, evidence }
    if (envBlocked) row.envBlocked = true
    rows.push(row)
    if (!pass && !envBlocked) failures.push(`${a.scenario}-${id}: expected=${expected} actual=${actual}`)
  }

  const expectOwner = a.switchMode === 'on' && a.scenario !== 'C5' ? 'nae' : 'renderer'
  const ownerSamples = samples.filter((s) => s.publisher?.owner === expectOwner)
  const ownerSeen = samples.some((s) => s.publisher?.owner != null)
  if (a.switchMode === 'on') {
    // M5-1b：on 场景已是真实 NAE 接线（task-20）——owner 断言不再默认 ENV-BLOCKED；
    // 仅在旧 main（无 getEngineState）导致 owner 全空时才标 ENV-BLOCKED。
    const legacySamples = samples.filter((s) => s.publisher?.activeEngine === 'legacy-native')
    assert('J2-owner', ownerSamples.length > 0 && rendererSamples.length === 0,
      'owner=nae 且无 activeEngine=none 样本（1b 真实接线）',
      `owner=nae=${ownerSamples.length}, none=${rendererSamples.length}, legacy=${legacySamples.length}, ownerSeen=${ownerSeen}`,
      file, !ownerSeen)
    assert('J2b-legacy-suppressed', legacySamples.length === 0, 'on 下不得再跑 legacy 链路', `legacy样本=${legacySamples.length}`, file, !ownerSeen)
    assert('J4-status', activeSamples.length > 0, '至少一个样本 status=active', `active=${activeSamples.length}/${samples.length}`, file)
  } else if (a.switchMode === 'shadow') {
    // 1a 语义：shadow 只做影子探测，不得出现 NAE 发布/NAE owner；legacy 会话运行是已有 renderer 行为，单独记信息项。
    const leaked = samples.filter((s) => s.publisher?.activeEngine === 'nae' || s.publisher?.owner === 'nae')
    const wrongOwner = samples.filter((s) => s.publisher?.owner != null && s.publisher.owner !== 'renderer')
    assert('J2-shadow-must-not-publish', leaked.length === 0, 'shadow 模式下不得出现 NAE 发布/owner=nae', `leaked=${leaked.length}`, file)
    assert('J2-shadow-owner', ownerSeen && wrongOwner.length === 0, 'shadow 下 owner=renderer', `wrongOwner=${wrongOwner.length}, owner样本=${ownerSamples.length}`, file, !ownerSeen)
    rows.push({ type: 'assert', case: `${a.scenario}-info-legacy-running`, pass: true, expected: '信息项：legacy 会话是否在跑（1a 不做抑制）', actual: `running样本=${samples.filter((s) => s.publisher?.running).length}`, evidence: file })
  } else {
    // 1a 语义：off 下 owner 必为 renderer（renderer 自持麦克风，legacy/renderer-SDK 均属 renderer）；
    // 不得出现 NAE 发布。legacy 会话自动启动属 1b 的抑制范围，这里如实记录为信息项。
    const naePub = samples.filter((s) => s.publisher?.activeEngine === 'nae' || s.publisher?.owner === 'nae')
    const wrongOwner = samples.filter((s) => s.publisher?.owner != null && s.publisher.owner !== 'renderer')
    assert('J2-off', naePub.length === 0, 'off 模式不得出现 NAE 发布', `nae样本=${naePub.length}`, file)
    assert('J2-off-owner', ownerSeen && wrongOwner.length === 0, 'off 下 owner=renderer 且 switchMode=off', `wrongOwner=${wrongOwner.length}, owner样本=${ownerSamples.length}`, file, !ownerSeen)
    rows.push({ type: 'assert', case: `${a.scenario}-info-legacy-running`, pass: true, expected: '信息项：legacy 会话是否在跑（1a 不做抑制，1b 处理）', actual: `running样本=${samples.filter((s) => s.publisher?.running).length}`, evidence: file })
  }

  // ------- M5-1b 运行态验收（C1-on）：发布推进 / renderer 无麦轨 / stop 幂等存活 -------
  if (a.switchMode === 'on' && a.scenario === 'C1') {
    const naeOnly = samples.filter((s) => s.publisher?.activeEngine === 'nae')
    const firstPub = naeOnly[0]?.publisher?.publishedFrames ?? -1
    const lastPub = naeOnly[naeOnly.length - 1]?.publisher?.publishedFrames ?? -1
    assert('J2b-publish-advancing', naeOnly.length >= 2 && lastPub > firstPub,
      'NAE publishedFrames 单调增长（双发反证之一）', `nae样本=${naeOnly.length}, first=${firstPub}, last=${lastPub}`, file)
    try {
      const mic = await pub.eval(MIC_SENDERS_EXPR)
      const hookOk = (mic?.pcs ?? 0) > 0
      assert('J2b-renderer-no-mic', hookOk ? (mic.audioSenders === 0) : false,
        'owner=nae 时 renderer 无麦克风 sender', JSON.stringify(mic), 'rtc-hook', !hookOk)
    } catch (e) {
      assert('J2b-renderer-no-mic', false, 'owner=nae 时 renderer 无麦克风 sender', String(e.message), 'rtc-hook', true)
    }
    try {
      const r = await pub.eval(STOP_IDEMPOTENT_EXPR)
      assert('J5-stop-idempotent', !!r?.ok && r.running === false && (r.elapsedMs ?? 9e9) <= 2000,
        '连续两次 stop 不抛错、running=false、≤2s（应用存活）', JSON.stringify(r), file)
    } catch (e) {
      assert('J5-stop-idempotent', false, '连续两次 stop 后应用存活', String(e.message), file)
    }
    // stop→start 时延：需要 renderer 保存的启动参数（startNativeSession opts），本机矩阵未注入 → ENV-BLOCKED
    assert('J5-stop-start-2s', false, 'stop→start ≤2s', '需 renderer 启动参数注入（C1 矩阵未保存 opts）', 'todo', true)
  }

  // C2 共享轨：语音 owner 不因共享改变（共享由 p3-6 脚本注入，此处只观测 video 帧推进）
  if (a.scenario === 'C2') {
    assert('J1-share-decoupled', samples.some((s) => s.framesAdvancing || s.viewer?.videoWidth > 0), '共享期间观看端有视频帧', `video样本=${samples.filter((s) => s.viewer?.videoWidth > 0).length}`, file)
  }
  // C6 回退：要求观测到 owner 从 nae 变成 renderer（或至少 reason 非空）
  if (a.scenario === 'C6') {
    const fellBack = samples.some((s) => s.publisher?.reason && String(s.publisher.reason).length > 0)
    assert('J6-fallback-reason', fellBack, '回退窗口 reason 非空', `reason样本=${samples.filter((s) => s.publisher?.reason).length}`, file)
  }
  // J5 静音连续性：100ms 采样不能替代逐帧能量 → ENV-BLOCKED（需 tap）
  assert('J5-silence', false, '逐帧能量（tap）无 >1 帧中断', '需 RRT_AUDIO_TAP_DIR 逐帧复算', 'tap', true)
  // J1/J3/J6/J7 服务端 participant/track 断言：需要 t46 只读接口或 CDP 服务端面板
  assert('J1-voice-connections', false, '服务端 participant 快照=1', '需 t46 participant 只读接口', 'server', true)
  assert('J6-no-duplicate', false, '无重复 voice participant', '需服务端快照', 'server', true)
  assert('J7-cleanup', false, '停止后 5s 无孤儿 participant', '需服务端快照', 'server', true)

  const pass = failures.length === 0
  const blockedAssertions = rows.filter((r) => r.type === 'assert' && r.envBlocked).map((r) => r.case)
  rows.push({ type: 'summary', scenario: a.scenario, pass, failures, blockedAssertions, samples: sampleCount, firstActiveMs: firstActiveTs ? firstActiveTs - start : null, firstVideoMs: firstVideoTs ? firstVideoTs - start : null })
  pub?.close()
  view?.close()
  writeJsonl(file, rows)
  console.log(JSON.stringify({ file, scenario: a.scenario, switch: a.switchMode, pass, failures, blockedAssertions, samples: sampleCount }, null, 2))
  return pass
}

async function main() {
  const a = parseArgs(process.argv.slice(2))
  fs.mkdirSync(a.out, { recursive: true })
  if (a.selfcheck) {
    const ok = await selfcheck(a)
    process.exit(ok ? 0 : 1)
  }
  const ok = await runScenario(a)
  process.exit(ok ? 0 : 1)
}

main().catch((e) => {
  console.error('[m5-1] 运行失败:', e?.stack || e)
  process.exit(2)
})
