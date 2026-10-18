/**
 * notify 唯一出口的「长告警必送达 + 原文必落证」判据（重构 P1 的验收本体）。
 *
 * 记录的是 2026-10-16~10-18 那 15 次 `message is too long`：通道有硬上限，
 * 而构造层把一个**当次全部会话 id** 的集合直接拼进正文（669 个 ≈ 25,985 字符，
 * 超 Telegram 4,096 上限 6.3 倍）⇒ 这条告警在会话数过百后**永久发不出去**。
 *
 * 本文件守三件事，缺一条就等于没修：
 *   A4-1 超长正文必须被截断到通道上限内（能送达）
 *   A4-2 截断必须留下可识别的标注（读的人知道这不是全文）
 *   A4-3 原文必须完整落盘（事后能追回被截掉的 669 个 id）
 *
 * ⚠ 每条判据都配**对照**：短文本必须原样不动。只测截断不测「不该截的没截」，
 * 判据会把「一律截断」也判绿——那是另一种坏。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clampAlertText, dumpAlertEvidence } from '../lib/transport.js'

const LIMIT = 3500

/** 构造真实事故样本：669 个会话 id 拼接（与 2026-10-18 实测同规模）。 */
function realIncidentPayload(n = 669) {
  const ids = Array.from({ length: n }, (_, i) => 'session-' + String(i).padStart(4, '0') + '-aaaaaaaa-bbbb-cccc-dddd')
  return '⚠ [守护] web 已重启但未能唤醒目标会话\n' + '候选=[' + ids.join(',') + ']'
}

test('A4-1 超长正文被截断到通道上限内', () => {
  const text = realIncidentPayload()
  assert.ok(text.length > 20000, '样本本身必须超长，否则这条判据没测到东西：' + text.length)
  const out = clampAlertText(text)
  assert.ok(out.length <= LIMIT, '截断后仍超限：' + out.length)
})

test('A4-1 对照：短文本必须原样不动（防「一律截断」被判绿）', () => {
  const short = '⚠ [守护] 端口 3080 等待超时'
  assert.equal(clampAlertText(short), short)
})

test('A4-2 截断留下可识别标注，且标注里带原始长度', () => {
  const text = realIncidentPayload()
  const out = clampAlertText(text)
  assert.ok(out.includes('已截断'), '正文里没有「已截断」标注，读的人会以为是全文')
  assert.ok(out.includes(String(text.length)), '标注里没有原始长度，无法判断丢了多少')
})

test('A4-2 头部结论必须活下来（截断不能从前面截）', () => {
  const text = realIncidentPayload()
  const out = clampAlertText(text)
  assert.ok(out.startsWith('⚠ [守护] web 已重启但未能唤醒目标会话'), '头部结论被截掉了——那正是最该看见的一行')
})

test('A4-3 原文完整落盘，可追回全部 id', () => {
  const dir = mkdtempSync(join(tmpdir(), 'notify-evidence-'))
  const text = realIncidentPayload()
  const saved = dumpAlertEvidence(dir, text, 'dual-channel-fail')
  assert.ok(saved !== null, '落盘返回 null（取证盲区又回来了）')
  assert.ok(existsSync(saved), '声称落盘但文件不存在：' + saved)
  const back = readFileSync(saved, 'utf8')
  assert.equal(back.length, text.length, '落盘内容与原文长度不一致')
  assert.equal(back, text, '落盘内容与原文不一致')
  assert.ok(back.includes('session-0668-'), '被截掉的尾部 id 没能追回——落盘没意义')
})

test('A4-3 落盘文件按原因打标签，便于按类归档', () => {
  const dir = mkdtempSync(join(tmpdir(), 'notify-evidence-tag-'))
  dumpAlertEvidence(dir, 'x', 'dual-channel-fail')
  const files = readdirSync(dir)
  assert.equal(files.length, 1)
  assert.match(files[0], /^alert-\d+-dual-channel-fail\.txt$/)
})

test('A4-3 观测绝不反噬主流程：不可写路径返回 null 且不抛', () => {
  // 用「把一个普通文件当目录用」制造必然失败——比权限位可移植，Windows 上也成立
  const base = mkdtempSync(join(tmpdir(), 'notify-bad-'))
  const blocker = join(base, 'not-a-dir')
  writeFileSync(blocker, 'x')
  assert.equal(
    dumpAlertEvidence(join(blocker, 'sub'), 'y', 'r'),
    null,
    '不可写时必须返回 null（不许抛、不许假装成功）',
  )
})
