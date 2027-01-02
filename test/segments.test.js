import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { clearSegments, pruneSegments } from '../src/local/segments.js'
import { tempDir } from './helpers.js'

test('3일 지난 파일과 빈 폴더만 지운다', () => {
  const root = join(tempDir(), '.tts-segments')
  for (const d of ['old', 'mixed']) mkdirSync(join(root, d), { recursive: true })
  const now = Date.now()
  const put = (p, days) => {
    writeFileSync(join(root, p), 'x')
    const t = (now - days * 86_400_000) / 1000
    utimesSync(join(root, p), t, t)
  }
  put('old/01-a.seg', 3.1)
  put('old/02-b.seg.9.tmp', 4)
  put('mixed/01-a.seg', 5)
  put('mixed/02-b.seg', 2.9)
  pruneSegments(root, now)
  assert.deepEqual(readdirSync(root), ['mixed'])
  assert.deepEqual(readdirSync(join(root, 'mixed')), ['02-b.seg'])
})

test('폴더가 없어도 오류가 나지 않는다', () => {
  const dir = join(tempDir(), 'none')
  pruneSegments(dir)
  clearSegments(dir)
  assert.equal(existsSync(dir), false)
})
