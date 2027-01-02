// src/local/relay.js
// VibeVoice 파이썬 프로세스의 실행과 종료 확인.
//
// 파이썬이 남은 채로 다음 시도가 시작되면 모델(약 13GB)이 두 벌 올라간다. 그래서
//   - 타임아웃이면 SIGKILL 뒤 실제로 종료된 것을 확인하고 나서 실패로 끝낸다.
//   - PID를 파일에 남겨, 워커가 먼저 죽은 경우에도 다음 회차가 찾아서 없앤다.

import { spawn, execFileSync } from 'child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { logger } from '../utils/logger.js'

const KILL_WAIT_MS = 60_000   // 스왑이 심하면 SIGKILL 뒤에도 정리에 시간이 걸린다

let active = null

/** 워커가 끝날 때 실행 중인 파이썬을 함께 종료한다. */
export function killActiveRelay() {
  active?.kill('SIGKILL')
}

/** 릴레이 실행 → 결과 요약. 타임아웃 뒤에도 종료가 확인되지 않으면 err.relayAlive=true. */
export function runRelay({ python, args, timeoutMs, pidFile, killWaitMs = KILL_WAIT_MS }) {
  return new Promise((resolve, reject) => {
    const proc = spawn(python, args, { env: { ...process.env, TOKENIZERS_PARALLELISM: 'false' } })
    active = proc
    if (proc.pid) writeFileSync(pidFile, String(proc.pid), 'utf8')

    let summary = null
    let stderr  = ''
    let timeoutError = null
    let killTimer
    const timer = setTimeout(() => {
      timeoutError = new Error(`VibeVoice 타임아웃 (${timeoutMs / 60000}분) — 스왑 스래싱 의심`)
      proc.kill('SIGKILL')
      killTimer = setTimeout(() => {
        timeoutError.relayAlive = true
        timeoutError.message += ` / 프로세스(pid=${proc.pid})가 아직 종료되지 않음`
        reject(timeoutError)
      }, killWaitMs)
    }, timeoutMs)

    const gone = () => {
      clearTimeout(timer)
      clearTimeout(killTimer)
      if (active === proc) active = null
      rmSync(pidFile, { force: true })
    }

    proc.stdout.on('data', chunk => {
      for (const line of String(chunk).split('\n')) {
        if (!line.trim()) continue
        if (line.startsWith('RELAY_RESULT ')) {
          try { summary = JSON.parse(line.slice('RELAY_RESULT '.length)) } catch { /* 무시 */ }
        } else {
          logger.info(`  ${line.trim()}`)
        }
      }
    })
    proc.stderr.on('data', c => { stderr += String(c) })

    proc.on('error', e => { gone(); reject(e) })
    proc.on('exit', () => {
      gone()
      if (timeoutError) reject(timeoutError)
    })
    proc.on('close', code => {
      if (code !== 0) return reject(new Error(`VibeVoice 종료코드 ${code}: ${stderr.slice(-500)}`))
      if (!summary)   return reject(new Error('VibeVoice 결과 요약 없음'))
      resolve(summary)
    })
  })
}

/** ps 한 줄. 프로세스가 없으면 '', ps 자체가 실패하면(응답 지연 등) null. */
function psLine(pid) {
  try {
    return execFileSync('/bin/ps', ['-o', 'stat=,command=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 }).trim()
  } catch (err) { return err.status === 1 ? '' : null }
}

/** 완전히 사라졌거나 메모리를 이미 돌려준 좀비(Z)면 true. 종료 중이거나 확인할 수 없으면 아직 있다고 본다. */
function isGone(pid) {
  const line = psLine(pid)
  return line === '' || Boolean(line?.startsWith('Z'))
}

/** 이전 회차가 남긴 파이썬을 종료한다. 남은 것이 없으면 true, 끝내 안 죽으면 false. */
export async function stopLeftoverRelay(pidFile, waitMs = KILL_WAIT_MS) {
  if (!existsSync(pidFile)) return true
  const pid = parseInt(readFileSync(pidFile, 'utf8'), 10)
  if (pid > 1) {
    const line = psLine(pid)
    if (line === null) return false   // 무엇인지 확인하지 못했으면 죽이지도, 시작하지도 않는다
    // 번호가 재사용된 다른 프로그램은 건드리지 않는다
    if (line.includes('vibevoice_relay.py')) {
      logger.warn(`[relay] 이전 VibeVoice 프로세스 종료 (pid=${pid})`)
      try { process.kill(pid, 'SIGKILL') } catch { /* 이미 종료 */ }
      const deadline = Date.now() + waitMs
      while (!isGone(pid)) {
        if (Date.now() > deadline) return false
        await new Promise(r => setTimeout(r, 200))
      }
    }
  }
  rmSync(pidFile, { force: true })
  return true
}
