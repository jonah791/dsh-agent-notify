/**
 * 去重状态重建单测（2026-10-18 · 事故 `t-79d7bdec`）
 *
 * 事故形状：`lastSent` 只活在进程内 ⇒ 重启归零 ⇒ 同键告警重判「首次」⇒ **冷却失效**
 *（越故障越发不出去、越重启越挡不住）。修法 = 从留痕（I4 的既有单一真源）重建。
 *
 * 关键样本是**两个方向的尸体**：
 *   - 没有 sent 行 ⇒ 必须返回 null（不许假装有历史）
 *   - 尾部窗口截掉了 sent 行 ⇒ 也必须返回 null（不许把「没读到」当成「发过」）
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rebuildDedupFromTrace } from '../lib/index.js'

const withTmp = (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'dedup-restore-'))
  try { return fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}
const line = (row) => JSON.stringify(row) + '\n'
const sentLine = (at, key) => line({ at, stage: 'sent', channel: 'node-fetch', dedupKey: key, chars: 332 })

describe('rebuildDedupFromTrace · 从留痕重建去重状态', () => {
  test('正例：最后一条 sent 行被还原为 {atMs, dedupKey}', () => {
    withTmp((dir) => {
      const p = join(dir, 'notify-trace.jsonl')
      writeFileSync(p, sentLine('2026-10-18T12:08:19.141Z', 'k-a'), 'utf8')
      const r = rebuildDedupFromTrace(p)
      assert.notEqual(r, null)
      assert.equal(r.atMs, Date.parse('2026-10-18T12:08:19.141Z'))
      assert.equal(r.dedupKey, 'k-a')
    })
  })

  test('取最新：多条 sent 时用最后一条（不是最早那条）', () => {
    withTmp((dir) => {
      const p = join(dir, 'notify-trace.jsonl')
      writeFileSync(p, sentLine('2026-10-18T01:00:00.000Z', 'old') + sentLine('2026-10-18T12:30:47.586Z', 'new'), 'utf8')
      const r = rebuildDedupFromTrace(p)
      assert.equal(r.atMs, Date.parse('2026-10-18T12:30:47.586Z'))
      assert.equal(r.dedupKey, 'new')
    })
  })

  test('尸体：只有 ready 行（无 sent）⇒ null —— 不假装有历史', () => {
    withTmp((dir) => {
      const p = join(dir, 'notify-trace.jsonl')
      writeFileSync(p, line({ at: '2026-10-18T12:00:00.000Z', stage: 'ready', ok: true }) + line({ at: '2026-10-18T12:01:00.000Z', stage: 'suppressed', dedupKey: 'x' }), 'utf8')
      assert.equal(rebuildDedupFromTrace(p), null)
    })
  })

  test('尸体：文件不存在 ⇒ null（不抛）', () => {
    withTmp((dir) => {
      assert.equal(rebuildDedupFromTrace(join(dir, 'nope.jsonl')), null)
    })
  })

  test('尸体：sent 行之前混着坏 JSON —— 跳过坏行仍找到 sent', () => {
    withTmp((dir) => {
      const p = join(dir, 'notify-trace.jsonl')
      writeFileSync(p, '{ 这不是 JSON\n' + sentLine('2026-10-18T12:08:19.141Z', 'k-a') + '{"at": broken\n', 'utf8')
      const r = rebuildDedupFromTrace(p)
      assert.equal(r?.dedupKey, 'k-a')
    })
  })

  test('尸体：sent 行 at 非法 ⇒ 跳过该行（不产出 NaN 时间）', () => {
    withTmp((dir) => {
      const p = join(dir, 'notify-trace.jsonl')
      writeFileSync(p, sentLine('not-a-date', 'bad') + sentLine('2026-10-18T12:08:19.141Z', 'good'), 'utf8')
      const r = rebuildDedupFromTrace(p)
      assert.equal(r?.dedupKey, 'good', '非法 at 的行应被跳过，而不是带着 NaN 返回')
      assert.ok(Number.isFinite(r.atMs))
    })
  })

  test('dedupKey 经归一化（大写 + 空白折叠）', () => {
    withTmp((dir) => {
      const p = join(dir, 'notify-trace.jsonl')
      writeFileSync(p, sentLine('2026-10-18T12:08:19.141Z', '  Life-Core   Orphan  '), 'utf8')
      assert.equal(rebuildDedupFromTrace(p)?.dedupKey, 'life-core orphan')
    })
  })

  test('窗口边界：>64KB 且 sent 在开头 ⇒ null（只读尾部，宁可不恢复也不假装发过）', () => {
    withTmp((dir) => {
      const p = join(dir, 'notify-trace.jsonl')
      const filler = line({ at: '2026-10-18T12:00:00.000Z', stage: 'ready', pad: 'x'.repeat(200) })
      writeFileSync(p, sentLine('2026-10-18T01:00:00.000Z', 'ancient') + filler.repeat(400), 'utf8')
      assert.equal(rebuildDedupFromTrace(p), null)
    })
  })

  test('窗口边界：>64KB 且 sent 在末尾 ⇒ 找得到', () => {
    withTmp((dir) => {
      const p = join(dir, 'notify-trace.jsonl')
      const filler = line({ at: '2026-10-18T12:00:00.000Z', stage: 'ready', pad: 'x'.repeat(200) })
      writeFileSync(p, filler.repeat(400) + sentLine('2026-10-18T12:30:47.586Z', 'fresh'), 'utf8')
      assert.equal(rebuildDedupFromTrace(p)?.dedupKey, 'fresh')
    })
  })
})
