import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runRelay, stopLeftoverRelay } from '../src/local/relay.js'
import { tempDir } from './helpers.js'

const IDLE = 'setInterval(() => {}, 1000)'
const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }

test('타임아웃은 프로세스가 실제로 종료된 뒤에 실패로 끝난다', async () => {
  const pidFile = join(tempDir(), 'relay.pid')
  const done = runRelay({ python: process.execPath, args: ['-e', IDLE], timeoutMs: 300, pidFile })
  const pid = Number(readFileSync(pidFile, 'utf8'))
  assert.ok(alive(pid))
  await assert.rejects(done, err => /타임아웃/.test(err.message) && !err.relayAlive)
  assert.equal(alive(pid), false)
  assert.equal(existsSync(pidFile), false)
})

test('이전 회차가 남긴 릴레이는 종료하고, 다른 프로그램은 건드리지 않는다', async t => {
  const pidFile = join(tempDir(), 'relay.pid')
  const relay = spawn(process.execPath, ['-e', IDLE, 'vibevoice_relay.py'])
  const other = spawn(process.execPath, ['-e', IDLE])
  t.after(() => { relay.kill('SIGKILL'); other.kill('SIGKILL') })

  writeFileSync(pidFile, String(relay.pid))
  const exited = once(relay, 'exit')
  assert.equal(await stopLeftoverRelay(pidFile, 10_000), true)
  assert.deepEqual(await exited, [null, 'SIGKILL'])

  writeFileSync(pidFile, String(other.pid))
  assert.equal(await stopLeftoverRelay(pidFile, 10_000), true)
  assert.equal(alive(other.pid), true)
  assert.equal(existsSync(pidFile), false)
})
