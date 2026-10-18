/**
 * transport.ts — 出外告警的**传输层**（IO）
 *
 * 本文件是已在线跑通的告警传输的**规范化副本**：在 2026-10-09 之前，完全相同的 7783 B
 * 传输实现在 `dsh-agent-watch` / `dsh-agent-sentinel` / `dsh-agent-guardian` 里各存一份
 * （三份同样大小）。本插件把这份能力收成**一个可被程序调用的服务**，供任何插件调用——
 * 「我不在场」类告警的缺口正因为此前**没有任何插件能程序化地把话送出机器**。
 *
 * 通道选择的实测依据（沿用原注释，勿删——它是这条通道存在的理由）：
 * 本环境 curl 8.21.0 是 Schannel 版，经 clash 代理（127.0.0.1:16888）时 CONNECT 隧道建立成功
 * 但随后的 TLS 握手一律失败（`curl -x http://127.0.0.1:16888 https://api.telegram.org` → exit 35，
 * `-k` / `--http1.1` / `--tlsv1.2` 各变体同样 35）；而同一代理、同一时刻 Node 内置 fetch
 * （OpenSSL）成功。⇒ 主通道 = spawn node 子进程 + 注入 `NODE_USE_ENV_PROXY`（该变量只在
 * **进程启动时**被 EnvHttpProxyAgent 读取，进程内设置无效），curl 仅作兜底。
 *
 * 子进程输出写临时文件而非管道：Windows 沙箱下捕获管道 stdio 的 spawn 会 EPERM；
 * 写文件形态在沙箱内与生产环境同样可用。
 *
 * ⚠ 边界（天花板诚实）：`dryRun` 只能证明**判据会触发、载荷被组装**，不能证明 Telegram 通道可用。
 * 通道可用性的证据来自它的前身（sentinel/watch 的告警已在生产送达过）；本插件沿用同一实现。
 */
import { spawn } from 'node:child_process'
import { readFileSync, existsSync, unlinkSync, appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'

/** 告警发送结果（channel 用于证据链：走的是哪条通道）。 */
export interface AlertTransportResult {
  ok: boolean
  /** 实际尝试并得出结论的通道；none = 未发送（缺凭据或被拒） */
  channel: 'node-fetch' | 'curl' | 'dry-run' | 'none'
  /** 人类可读结论（含失败原因），供落盘证据使用 */
  detail: string
}

/** 发送参数。 */
export interface AlertTransportOptions {
  token: string
  chatId: string
  text: string
  /** curl 兜底通道使用的 http 代理（node-fetch 通道走 env 代理变量） */
  proxy?: string
  /** 单通道超时（ms） */
  timeoutMs?: number
  /** 干跑：不发送，把载荷追加到 dryRunPath（用于验收与调试，不占主人带宽） */
  dryRun?: boolean
  /** 干跑落点（dryRun 为 true 时必填，否则干跑本身也失败——不许静默吞掉） */
  dryRunPath?: string
  /** 双通道均失败时，完整正文的落盘目录（缺省 `${DSH_HOME}/alert-evidence`） */
  evidenceDir?: string
}

/** 子进程内执行的取回脚本：POST JSON，把响应体写入文件。 */
const FETCH_SCRIPT = `
const [url, body, outPath] = process.argv.slice(1)
const fs = require('node:fs')
fetch(url, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body,
  signal: AbortSignal.timeout(Number(process.env.ALERT_TIMEOUT_MS || 12000)),
}).then((r) => r.text())
  .then((t) => { fs.writeFileSync(outPath, t, 'utf8') })
  .catch((e) => { fs.writeFileSync(outPath, 'ERR ' + String(e), 'utf8'); process.exit(2) })
`

/**
 * 判定一次 Telegram API 回复是否真的送达（纯函数，可离线单测）。
 * 判据 = 子进程退出码 0 **且** 响应体 `ok === true`；只满足其一都算失败
 * （实测存在「exit 0 但 API 返回 ok=false」的形态，单看退出码会误报已送达）。
 * @param code - 子进程退出码（null = 未正常退出）
 * @param stdout - 响应体原文
 * @returns 是否送达与原因
 */
export function judgeTelegramResponse(code: number | null, stdout: string): { ok: boolean; detail: string } {
  if (stdout.startsWith('ERR ')) return { ok: false, detail: stdout.slice(0, 200) }
  let parsed: { ok?: boolean; description?: string } | null = null
  try {
    parsed = JSON.parse(stdout) as { ok?: boolean; description?: string }
  } catch {
    return { ok: false, detail: '响应非 JSON（exit=' + String(code) + '）：' + stdout.slice(0, 150) }
  }
  if (code !== 0) return { ok: false, detail: 'exit=' + String(code) + ' 响应=' + stdout.slice(0, 150) }
  if (parsed.ok !== true) return { ok: false, detail: 'API 拒绝：' + (parsed.description ?? stdout.slice(0, 150)) }
  return { ok: true, detail: 'ok' }
}

/** 主通道：spawn node 子进程（注入 NODE_USE_ENV_PROXY）执行 fetch。 */
function sendViaNodeFetch(url: string, body: string, timeoutMs: number): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const outPath = join(tmpdir(), 'dsh-notify-' + process.pid + '-' + Date.now() + '.json')
    const child = spawn(process.execPath, ['-e', FETCH_SCRIPT, url, body, outPath], {
      env: { ...process.env, NODE_USE_ENV_PROXY: '1', ALERT_TIMEOUT_MS: String(timeoutMs) },
      windowsHide: true,
      stdio: 'ignore',
    })
    const finish = (code: number | null): void => {
      let out = ''
      try {
        if (existsSync(outPath)) out = readFileSync(outPath, 'utf8')
      } catch { /* 读失败即无响应体，由判据报失败 */ }
      try {
        if (existsSync(outPath)) unlinkSync(outPath)
      } catch { /* 临时文件清理失败无害 */ }
      resolve({ code, out })
    }
    child.on('error', (e) => resolve({ code: null, out: 'ERR spawn ' + String(e) }))
    child.on('close', (code) => finish(code))
  })
}

/** 兜底通道：curl.exe + 显式代理（保留原行为，仅在主通道失败后尝试）。 */
function sendViaCurl(url: string, body: string, proxy: string, timeoutMs: number): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const outPath = join(tmpdir(), 'dsh-notify-curl-' + process.pid + '-' + Date.now() + '.json')
    const child = spawn('curl.exe', [
      '-s', '--max-time', String(Math.ceil(timeoutMs / 1000)),
      '-x', proxy,
      '-H', 'Content-Type: application/json',
      '-d', body,
      '-o', outPath,
      url,
    ], { windowsHide: true, stdio: 'ignore' })
    const finish = (code: number | null): void => {
      let out = ''
      try {
        if (existsSync(outPath)) out = readFileSync(outPath, 'utf8')
      } catch { /* 同主通道 */ }
      try {
        if (existsSync(outPath)) unlinkSync(outPath)
      } catch { /* 同主通道 */ }
      resolve({ code, out })
    }
    child.on('error', (e) => resolve({ code: null, out: 'ERR spawn ' + String(e) }))
    child.on('close', (code) => finish(code))
  })
}

/**
 * Telegram sendMessage 单条正文上限 4096 字符；留余量（转义与计数差异）。
 *
 * **本文件是这份能力的唯一正本**（2026-10-18 重构 P1）。在此之前，同一实现以
 * `alert-transport.ts` 之名在 `dsh-agent-guardian` / `dsh-agent-sentinel` / `dsh-agent-watch`
 * 各存一份、独立演化 ⇒ 10-17 只给 guardian 那份加了截断，而真正在发告警的是 sentinel
 * ⇒ `message is too long` 原样复发 15 次（跨 10-16~10-18）。收成一份后，「改一处不等于
 * 改全部」这个失效形态在结构上消失——不是靠纪律，是靠只剩一个落点。
 */
const TELEGRAM_TEXT_LIMIT = 3500

/**
 * 把超长告警正文截断到通道上限内。
 *
 * 存在理由：通道有硬上限时，**正文必须自带截断**——否则告警越「信息完整」越送不出去。
 * 本机实测（2026-10-18）：一个「候选集合」字段是**当次全部会话 id**，669 个会话拼接约
 * 25,985 字符，而 Telegram 上限 4,096 ⇒ 超限 6.3 倍，双通道全被
 * `Bad Request: message is too long` 拒绝。
 *
 * 策略：保留头部（结论在最前），尾部标注原长度。截断只发生在发送层，源头日志不受影响。
 * @param text - 原始告警正文
 * @returns 不超过 TELEGRAM_TEXT_LIMIT 的正文（短文本原样返回）
 */
export function clampAlertText(text: string): string {
  if (text.length <= TELEGRAM_TEXT_LIMIT) return text
  const tail = '…（已截断，原文 ' + String(text.length) + ' 字符）'
  return text.slice(0, TELEGRAM_TEXT_LIMIT - tail.length) + tail
}

/**
 * 把**未截断的完整正文**落盘留证，供发送失败后追溯。
 *
 * 存在理由：告警被拒时日志只有一句「message is too long」，
 * **没有任何地方能回答「被拒的正文多长、长什么样、是哪类告警拼出来的」**。
 * 截断发生在发送层，故原始正文必须在此**截断之前**落盘。
 *
 * 观测绝不反噬主流程（AGENTS.md §5.22 规则 3）：任何异常吞掉并返回 `null`。
 * @param dir - 证据目录（不存在则尝试创建）
 * @param text - 原始完整正文（截断前）
 * @param reason - 结论原因短标签（写入文件名，便于按类归档）
 * @returns 落盘路径；不可写 ⇒ `null`（不抛错、不影响发送）
 */
export function dumpAlertEvidence(dir: string, text: string, reason: string): string | null {
  try {
    mkdirSync(dir, { recursive: true })
    const safe = reason.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 40)
    const path = join(dir, 'alert-' + String(Date.now()) + '-' + safe + '.txt')
    writeFileSync(path, text, 'utf8')
    return path
  } catch {
    return null
  }
}

/** 干跑落点：把载荷原样追加到文件（验收时用，不占主人带宽）。 */
function dryRunWrite(path: string, payload: Record<string, unknown>): AlertTransportResult {
  if (!path || path.trim().length === 0) {
    return { ok: false, channel: 'none', detail: 'dryRun 已开但 dryRunPath 未配置——拒绝静默丢弃' }
  }
  try {
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, JSON.stringify(payload) + '\n', 'utf8')
    return { ok: true, channel: 'dry-run', detail: '已写入 ' + path }
  } catch (err) {
    return { ok: false, channel: 'none', detail: '干跑落盘失败：' + String(err) }
  }
}

/**
 * 发送告警：主通道 node-fetch → 失败则 curl 兜底；每次调用返回可落盘的结论。
 * @param opts - 发送参数
 * @returns 是否送达、所用通道、结论详情
 */
export async function sendTelegramAlert(opts: AlertTransportOptions): Promise<AlertTransportResult> {
  const { token, chatId, text } = opts
  if (opts.dryRun === true) {
    return dryRunWrite(opts.dryRunPath ?? '', { dryRun: true, chatId, text, at: new Date().toISOString() })
  }
  if (!token || !chatId) {
    return { ok: false, channel: 'none', detail: '未配置 telegramBotToken/telegramChatId（告警通道不可用）' }
  }
  const timeoutMs = opts.timeoutMs ?? 15000
  const url = 'https://api.telegram.org/bot' + token + '/sendMessage'
  const body = JSON.stringify({ chat_id: Number(chatId), text: clampAlertText(text), disable_notification: false })

  const primary = await sendViaNodeFetch(url, body, timeoutMs)
  const primaryJudge = judgeTelegramResponse(primary.code, primary.out)
  if (primaryJudge.ok) return { ok: true, channel: 'node-fetch', detail: 'node-fetch 送达' }

  const proxy = opts.proxy || 'http://127.0.0.1:16888'
  const fallback = await sendViaCurl(url, body, proxy, timeoutMs)
  const fallbackJudge = judgeTelegramResponse(fallback.code, fallback.out)
  if (fallbackJudge.ok) return { ok: true, channel: 'curl', detail: 'curl 兜底送达（主通道失败：' + primaryJudge.detail + '）' }

  // 双通道都失败：把**截断前的完整正文**落盘（P0 遗留的取证盲区，2026-10-18 补到唯一出口）。
  // 没有这一步，事后只能看到「message is too long」而无法回答「被拒的正文长什么样」。
  const evidenceDir = opts.evidenceDir || join(process.env['DSH_HOME'] || process.cwd(), 'alert-evidence')
  const saved = dumpAlertEvidence(evidenceDir, text, 'dual-channel-fail')
  const evidenceNote = saved
    ? '（原文 ' + String(text.length) + ' 字符已落盘：' + saved + '）'
    : '（原文 ' + String(text.length) + ' 字符落盘失败）'

  return {
    ok: false,
    channel: 'curl',
    detail: '双通道均失败：node-fetch[' + primaryJudge.detail + '] curl[' + fallbackJudge.detail + '] ' + evidenceNote,
  }
}
