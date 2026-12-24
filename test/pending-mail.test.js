import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deliverMail, loadPending, retryPendingMail } from '../src/local/pending-mail.js'
import { readableFromSlug } from '../src/utils/date.js'
import { tempDir } from './helpers.js'

const ROW = { id: 7, user_id: 'u', date: '2026-12-20', script: 's', audio_url: 'https://e.com/a.mp3' }

function setup({ today = '2026-12-21', row = ROW } = {}) {
  const s = { sent: [], alerts: [], fail: false }
  s.deps = {
    file: join(tempDir(), 'pending.json'),
    send: async r => { if (s.fail) throw new Error('smtp down'); s.sent.push(r.id) },
    fetchRow: async () => row,
    alert: async a => { s.alerts.push(a.errorMessage) },
    today: () => today,
  }
  return s
}

test('성공한 메일은 기록에 남지 않고 다시 보내지 않는다', async () => {
  const s = setup()
  await deliverMail(ROW, s.deps)
  await retryPendingMail(s.deps)
  assert.deepEqual(s.sent, [7])
  assert.deepEqual(loadPending(s.deps.file), [])
})

test('실패한 메일은 다음 실행에서 한 번만 다시 보낸다', async () => {
  const s = setup()
  s.fail = true
  await assert.rejects(deliverMail(ROW, s.deps), err => err.mailFailed === true)
  await retryPendingMail(s.deps)               // 또 실패 → 남아 있어야 한다
  assert.equal(loadPending(s.deps.file)[0].state, 'failed')
  s.fail = false
  await retryPendingMail(s.deps)
  await retryPendingMail(s.deps)
  assert.deepEqual(s.sent, [7])
  assert.equal(s.alerts.length, 1)
})

test('3일까지는 보내고, 넘으면 보내지 않고 알림 후 지운다', async () => {
  for (const [today, sent] of [['2026-12-23', [7]], ['2026-12-24', []]]) {
    const s = setup({ today })
    writeFileSync(s.deps.file, JSON.stringify([{ id: 7, user_id: 'u', date: ROW.date, state: 'failed' }]))
    await retryPendingMail(s.deps)
    assert.deepEqual(s.sent, sent)
    assert.equal(s.alerts.length, sent.length ? 0 : 1)
    assert.deepEqual(loadPending(s.deps.file), [])
  }
})

test('발송 도중 죽은 기록은 중복을 피해 다시 보내지 않고 알린다', async () => {
  const s = setup()
  writeFileSync(s.deps.file, JSON.stringify([{ id: 7, user_id: 'u', date: ROW.date, state: 'sending' }]))
  await retryPendingMail(s.deps)
  assert.deepEqual(s.sent, [])
  assert.equal(s.alerts.length, 1)
  assert.deepEqual(loadPending(s.deps.file), [])
})

test('깨진 파일은 옆으로 옮기고 계속한다', async () => {
  const s = setup()
  writeFileSync(s.deps.file, '{oops')
  await retryPendingMail(s.deps)
  assert.ok(existsSync(`${s.deps.file}.corrupt`))
})

test('메일 날짜는 회차 날짜로 찍힌다', () => {
  assert.equal(readableFromSlug('2026-12-16'), 'December 16, 2026')
})
