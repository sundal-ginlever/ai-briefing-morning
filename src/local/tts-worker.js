// src/local/tts-worker.js
// 맥미니 로컬 TTS 워커 — VibeVoice로 음성을 만들고 발송까지 처리한다.
//
// 배경: 브리핑 파이프라인은 GitHub Actions에서 돌지만 Actions 러너는
// 맥미니의 로컬 모델에 접근할 수 없다. 그래서 역할을 나눈다.
//   Actions : 뉴스 선정 → 대본 생성 → DB 로그(audio_url=null) + MD 커밋
//   맥미니   : audio_url이 빈 로그를 집어 → TTS → 업로드 → 이메일 → audio_url 갱신
// DB를 큐로 쓰므로 맥미니가 꺼져 있던 날도 켜지면 밀린 음성과 메일을 따라잡는다.
// 주의: SKIP_AUDIO=true인 평시에는 Actions가 메일을 보내지 않는다. 맥미니가 꺼져 있거나
// 이 워커가 돌지 않으면 그날은 메일도 알림도 없다(대본 MD 커밋만 남는다).
//
// 실행: node src/local/tts-worker.js [--days=3] [--dry-run]
//       node src/local/tts-worker.js --check-gpu   (GPU·메모리 측정값만 출력, 음성 생성 없음)

import { spawn, execFileSync } from 'child_process'
import { readFileSync, writeFileSync, unlinkSync, existsSync, mkdirSync } from 'fs'
import { join, dirname }    from 'path'
import { fileURLToPath }    from 'url'
import { config }           from '../../config/index.js'
import { logger }           from '../utils/logger.js'
import { saveAudio }        from '../providers/storage.js'
import { sendBriefingEmail, sendFailureAlert } from '../providers/email.js'
import { getPendingAudioLogs, updateLogAudio, getRecipientEmail, getUnsentEmailLogs, markEmailSent } from '../providers/db.js'
import { readableFromSlug } from '../utils/date.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(__dirname, '..', '..')

const days     = parseInt(process.argv.find(a => a.startsWith('--days='))?.split('=')[1] ?? '3', 10)
const isDryRun = process.argv.includes('--dry-run')
const isCheckGpu = process.argv.includes('--check-gpu')

// VibeVoice 런타임 — 모델과 venv는 레포 밖(25_vibevoice)에 있으므로 env로 주입
const VV = {
  python:    process.env.VIBEVOICE_PYTHON,
  model:     process.env.VIBEVOICE_MODEL,
  voicesDir: process.env.VIBEVOICE_VOICES_DIR,
  anchor:    process.env.VIBEVOICE_ANCHOR ?? 'Maya',
  body:      process.env.VIBEVOICE_BODY   ?? 'Frank,Alice,Carter,Alice,Carter',
  // 스래싱 방어: 정상은 6~9분이므로 그 3배를 넘으면 갈아대는 중으로 본다.
  // (네이티브 멀티화자 실패 시 13~30시간을 갈았던 전례가 있어 상한이 필수)
  timeoutMs: parseInt(process.env.VIBEVOICE_TIMEOUT_MS ?? '1800000', 10),
}

// Ollama와의 조율 — 별도 락 시스템을 새로 만드는 대신, Ollama가 이미 노출하는
// 상태(`ollama ps`)를 그대로 물어본다. weekly-research 등 Ollama를 쓰는 다른
// 크론이 시각을 옮기거나 예상보다 오래 걸려도, VibeVoice가 알아서 비켜준다.
// keep_alive=5m이라 대부분 waitMaxMs 안에 자연히 풀리고, 정 안 풀리면 이번 회차는
// 건너뛰고 다음 크론(05:15↔08:00)이 따라잡는다 — 매일 실행되는 배치 작업이라
// 한 슬롯 미루는 게 상주 데몬을 새로 만드는 것보다 훨씬 단순하다.
const OLLAMA = {
  waitMaxMs:  parseInt(process.env.VIBEVOICE_OLLAMA_WAIT_MAX_MS ?? '600000', 10),  // 10분
  pollMs:     parseInt(process.env.VIBEVOICE_OLLAMA_POLL_MS     ?? '30000', 10),   // 30초
}

/** ollama ps 결과로 로드된 모델이 있는지 확인. ollama가 없거나 오류나면 '안 바쁨'으로 간주. */
function isOllamaBusy() {
  try {
    const out = execFileSync('ollama', ['ps'], { encoding: 'utf8', timeout: 5000 })
    // 헤더 한 줄만 있으면 로드된 모델 없음
    return out.trim().split('\n').length > 1
  } catch {
    return false
  }
}

/** Ollama가 비워질 때까지 최대 waitMaxMs 대기. 끝내 안 비면 false(양보 실패). */
async function waitForOllamaIdle() {
  if (!isOllamaBusy()) return true
  logger.info(`[tts-worker] Ollama 모델 로드 중 — 최대 ${OLLAMA.waitMaxMs / 60000}분 대기`)
  const deadline = Date.now() + OLLAMA.waitMaxMs
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, OLLAMA.pollMs))
    if (!isOllamaBusy()) {
      logger.info('[tts-worker] Ollama 유휴 확인 — 진행')
      return true
    }
  }
  logger.warn('[tts-worker] Ollama가 계속 사용 중 — 이번 회차 건너뜀 (다음 크론이 따라잡음)')
  return false
}

// GPU·메모리 조율 — VibeVoice는 약 13GB를 쓰므로 GPU를 계속 쓰는 앱이 옆에 있으면
// 스왑 스래싱으로 30분 타임아웃이 난다(2026-12-15: 밤새 켜진 ELDO, GPU 28%).
// 대기 시간·간격은 Ollama 설정을 그대로 쓴다.
const GPU = {
  busyPct:    parseInt(process.env.VIBEVOICE_GPU_BUSY_PCT ?? '20', 10),
  minFreePct: parseInt(process.env.VIBEVOICE_MIN_FREE_PCT ?? '40', 10),  // 정상 회차는 시작 시 70% 이상
  samples:    5,      // 순간값이 크게 튀므로(유휴 중에도 78% 관측) 중앙값을 쓴다
  sampleMs:   2000,
}

/** GPU 사용률(%). 읽지 못하면 null. */
function readGpuPct() {
  try {
    const out = execFileSync('/usr/sbin/ioreg', ['-r', '-d', '1', '-c', 'IOAccelerator'], { encoding: 'utf8', timeout: 5000 })
    const m = out.match(/"Device Utilization %"=(\d+)/)
    return m ? Number(m[1]) : null
  } catch { return null }
}

/** 메모리 여유(%). 읽지 못하면 null. */
function readFreePct() {
  try {
    const out = execFileSync('/usr/bin/memory_pressure', ['-Q'], { encoding: 'utf8', timeout: 5000 })
    const m = out.match(/free percentage:\s*(\d+)%/)
    return m ? Number(m[1]) : null
  } catch { return null }
}

/** 프로세스별 누적 GPU 시간(ns). 두 시점의 차이로 '지금 GPU를 쓰는 앱'을 찾는다. */
function readGpuTimes() {
  const times = new Map()
  try {
    const out = execFileSync('/usr/sbin/ioreg', ['-r', '-l', '-w0', '-c', 'IOAccelerator'],
      { encoding: 'utf8', timeout: 5000, maxBuffer: 64 * 1024 * 1024 })
    // 클라이언트 항목 하나에 creator와 AppUsage가 한 번씩 나온다 (순서는 보장되지 않음)
    for (const block of out.split('+-o ')) {
      const who = block.match(/"IOUserClientCreator" = "([^"]+)"/)?.[1]
      if (!who) continue
      const sum = [...block.matchAll(/"accumulatedGPUTime"=(\d+)/g)].reduce((a, m) => a + Number(m[1]), 0)
      times.set(who, (times.get(who) ?? 0) + sum)
    }
  } catch { /* 안내용이라 실패해도 무시 */ }
  return times
}

/** 메모리 상위 프로세스 이름 (알림 안내용) */
function topMemory(n = 4) {
  try {
    const out = execFileSync('/bin/ps', ['-axo', 'rss=,comm='], { encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024 * 1024 })
    return out.trim().split('\n')
      .map(l => l.trim().match(/^(\d+)\s+(.*)$/)).filter(Boolean)
      .sort((a, b) => b[1] - a[1]).slice(0, n)
      .map(m => `${m[2].split('/').pop()} ${Math.round(m[1] / 1024)}MB`)
  } catch { return [] }
}

/** GPU·메모리 상태 측정. 측정 실패(null)는 '안 바쁨'으로 본다 — 점검 오류로 음성을 막지 않기 위함. */
async function probeResources() {
  const before = readGpuTimes()
  const vals = []
  for (let i = 0; i < GPU.samples; i++) {
    if (i) await new Promise(r => setTimeout(r, GPU.sampleMs))
    const v = readGpuPct()
    if (v != null) vals.push(v)
  }
  const after   = readGpuTimes()
  const gpuPct  = vals.length ? vals.sort((a, b) => a - b)[Math.floor(vals.length / 2)] : null
  const freePct = readFreePct()
  const topGpu  = [...after]
    .map(([who, t]) => [who, t - (before.get(who) ?? t)])
    .filter(([, d]) => d > 0).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([who]) => who)
  const busy = (gpuPct != null && gpuPct > GPU.busyPct) || (freePct != null && freePct < GPU.minFreePct)
  return { busy, gpuPct, freePct, topGpu, topMem: topMemory() }
}

/** GPU·메모리에 여유가 생길 때까지 대기. 여유가 있으면 null, 끝내 없으면 마지막 측정값. */
async function waitForResources() {
  let r = await probeResources()
  logger.info(`[tts-worker] GPU ${r.gpuPct ?? '?'}% / 메모리 여유 ${r.freePct ?? '?'}%`)
  if (!r.busy) return null
  logger.info(`[tts-worker] GPU·메모리 사용 중 — 최대 ${OLLAMA.waitMaxMs / 60000}분 대기 (GPU: ${r.topGpu.join(', ')})`)
  const deadline = Date.now() + OLLAMA.waitMaxMs
  while (Date.now() < deadline) {
    await new Promise(res => setTimeout(res, OLLAMA.pollMs))
    r = await probeResources()
    if (!r.busy) {
      logger.info(`[tts-worker] 여유 확인 — 진행 (GPU ${r.gpuPct ?? '?'}% / 메모리 여유 ${r.freePct ?? '?'}%)`)
      return null
    }
  }
  return r
}

const ENV_NAMES = { python: 'VIBEVOICE_PYTHON', model: 'VIBEVOICE_MODEL', voicesDir: 'VIBEVOICE_VOICES_DIR' }

function assertRuntime() {
  const missing = Object.keys(ENV_NAMES).filter(k => !VV[k])
  if (missing.length) {
    throw new Error(`VibeVoice 설정 누락: ${missing.map(m => ENV_NAMES[m]).join(', ')}`)
  }
  if (!existsSync(VV.python))    throw new Error(`VIBEVOICE_PYTHON 없음: ${VV.python}`)
  if (!existsSync(VV.voicesDir)) throw new Error(`VIBEVOICE_VOICES_DIR 없음: ${VV.voicesDir}`)
}

/** 파이썬 릴레이 실행 → WAV 경로와 요약 반환. 타임아웃 시 강제 종료. */
function runRelay(scriptPath, outPath) {
  return new Promise((resolve, reject) => {
    const args = [
      join(REPO_ROOT, 'scripts', 'vibevoice_relay.py'),
      '--script', scriptPath,
      '--out',    outPath,
      '--model',  VV.model,
      '--voices-dir', VV.voicesDir,
      '--anchor', VV.anchor,
      '--body',   VV.body,
    ]
    const proc = spawn(VV.python, args, {
      env: { ...process.env, TOKENIZERS_PARALLELISM: 'false' },
    })

    let summary = null
    let stderr  = ''
    const timer = setTimeout(() => {
      proc.kill('SIGKILL')
      reject(new Error(`VibeVoice 타임아웃 (${VV.timeoutMs / 60000}분) — 스왑 스래싱 의심`))
    }, VV.timeoutMs)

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

    proc.on('error', e => { clearTimeout(timer); reject(e) })
    proc.on('close', code => {
      clearTimeout(timer)
      if (code !== 0) return reject(new Error(`VibeVoice 종료코드 ${code}: ${stderr.slice(-500)}`))
      if (!summary)   return reject(new Error('VibeVoice 결과 요약 없음'))
      resolve(summary)
    })
  })
}

/** WAV → MP3 (파이프라인 산출물 형식을 Gemini 시절과 동일하게 유지) */
async function wavToMp3(wavPath) {
  const { execSync } = await import('child_process')
  const mp3Path = wavPath.replace(/\.wav$/, '.mp3')
  execSync(`ffmpeg -y -i "${wavPath}" -c:a libmp3lame -b:a 128k "${mp3Path}"`, { stdio: 'ignore' })
  return mp3Path
}

/**
 * 브리핑 메일 발송 + 발송 표시.
 * 메일 날짜는 보내는 날이 아니라 그 회차의 날짜(row.date)로 찍는다.
 */
async function deliverEmail(row) {
  const userTag = row.user_id ? `[user:${row.user_id.slice(0, 8)}]` : '[default]'
  if (!config.email.briefingEnabled) {
    // 브리핑 메일을 끈 상태: 처리된 것으로 표시해 두어야 나중에 다시 켰을 때 밀린 메일이 쏟아지지 않는다
    logger.info(`${userTag} ${row.date} BRIEFING_EMAIL=off — 메일 생략 (팟캐스트 피드로만 제공)`)
    await markEmailSent(row.id)
    return
  }
  const to = await getRecipientEmail(row.user_id) || config.email.to
  if (!to) {
    logger.warn(`${userTag} 수신 이메일을 찾을 수 없어 발송 생략`)
    return
  }

  const headlines = Array.isArray(row.articles) ? row.articles.map(a => a.title).filter(Boolean) : []
  await sendBriefingEmail({
    audioUrl: row.audio_url, script: row.script, headlines,
    date: readableFromSlug(row.date),
    to,
  })
  await markEmailSent(row.id)
}

/**
 * 음성은 올라갔는데 메일이 실패했던 회차를 다시 보낸다.
 * 예전엔 audio_url을 먼저 채운 뒤 메일이 실패하면 그 행이 대기열에서 빠져 다시 보내지 않았다.
 * GPU를 쓰지 않으므로 Ollama·리소스 확인 전에 처리한다.
 */
async function resendUnsentEmails() {
  if (isDryRun) return
  const unsent = await getUnsentEmailLogs(days)
  if (unsent.length === 0) return
  logger.info(`[tts-worker] 메일 재발송 대상 ${unsent.length}건`)
  for (const row of unsent) {
    try {
      await deliverEmail(row)
      logger.info(`[tts-worker] ${row.date} 메일 재발송 완료`)
    } catch (err) {
      logger.error(`[tts-worker] ${row.date} 메일 재발송 실패: ${err.message}`)
      await sendFailureAlert({
        userId: row.user_id, date: row.date,
        errorMessage: `메일 재발송 실패: ${err.message}`,
      }).catch(() => {})
    }
  }
}

async function processLog(row) {
  const userTag = row.user_id ? `[user:${row.user_id.slice(0, 8)}]` : '[default]'
  logger.info(`${userTag} ${row.date} 음성 생성 시작`)

  const tmpDir = join(REPO_ROOT, '.tts-tmp')
  mkdirSync(tmpDir, { recursive: true })
  const base       = `${row.user_id ? row.user_id.slice(0, 8) : 'default'}-${row.date}`
  const scriptPath = join(tmpDir, `${base}.txt`)
  const wavPath    = join(tmpDir, `${base}.wav`)
  let mp3Path      = null

  try {
    writeFileSync(scriptPath, row.script, 'utf8')

    const summary = await runRelay(scriptPath, wavPath)
    logger.info(`${userTag} 오디오 ${summary.duration_sec}초 / 생성 ${summary.generate_sec}초 / RTF ${summary.rtf}x / 보이스 ${summary.voices.join(',')}`)

    if (isDryRun) {
      logger.info(`${userTag} DRY RUN — 업로드/발송 생략 (${wavPath})`)
      return
    }

    mp3Path = await wavToMp3(wavPath)
    const audioBuffer = readFileSync(mp3Path)
    const audioUrl    = await saveAudio(audioBuffer, `${base}.mp3`)

    // 업로드가 끝나면 곧바로 audio_url을 채운다.
    // 이메일 실패로 재실행되더라도 음성을 다시 만들지 않게 하기 위함(6~9분 낭비 방지).
    await updateLogAudio(row.id, audioUrl, 'vibevoice', Math.round(summary.duration_sec * 1000))

    await deliverEmail({ ...row, audio_url: audioUrl })
    logger.info(`${userTag} ${row.date} 완료`)
  } finally {
    for (const p of [scriptPath, wavPath, mp3Path]) {
      if (p && existsSync(p)) { try { unlinkSync(p) } catch { /* 무시 */ } }
    }
  }
}

// 중복 실행 방지 — 워커 두 개가 겹치면 모델이 두 벌 올라가 스왑이 터진다.
// 여러 시각에 크론을 걸어 따라잡기를 노리므로 락이 반드시 필요하다.
const LOCK = join(REPO_ROOT, '.tts-worker.lock')

function acquireLock() {
  if (existsSync(LOCK)) {
    const pid = parseInt(readFileSync(LOCK, 'utf8').trim(), 10)
    let alive = false
    try { process.kill(pid, 0); alive = true } catch { alive = false }
    if (alive) return false
    logger.warn(`[tts-worker] 죽은 락 정리 (pid=${pid})`)
  }
  writeFileSync(LOCK, String(process.pid), 'utf8')
  return true
}

function releaseLock() {
  if (isCheckGpu) return  // 측정만 할 때는 락을 잡지 않으므로, 실행 중인 워커의 락을 지우면 안 된다
  if (existsSync(LOCK)) { try { unlinkSync(LOCK) } catch { /* 무시 */ } }
}

async function main() {
  if (isCheckGpu) {
    console.log(JSON.stringify({ ...(await probeResources()), 기준: { busyPct: GPU.busyPct, minFreePct: GPU.minFreePct } }, null, 2))
    return
  }
  assertRuntime()
  if (!acquireLock()) {
    logger.info('[tts-worker] 다른 인스턴스가 실행 중 — 종료')
    return
  }
  await resendUnsentEmails()

  logger.info(`[tts-worker] 대기중인 브리핑 조회 (최근 ${days}일)`)

  const pending = await getPendingAudioLogs(days)
  if (pending.length === 0) {
    logger.info('[tts-worker] 처리할 항목 없음')
    return
  }
  logger.info(`[tts-worker] ${pending.length}건 발견`)

  // 처리할 게 있을 때만 Ollama 상태를 확인한다 (없으면 기다릴 이유가 없음)
  if (!(await waitForOllamaIdle())) return

  // 30분 타임아웃까지 갈아대는 대신 이번 회차를 건너뛰고, 무엇을 닫으면 되는지 알린다
  const blocked = await waitForResources()
  if (blocked) {
    const { gpuPct, freePct, topGpu, topMem } = blocked
    logger.warn(`[tts-worker] GPU·메모리가 계속 사용 중 — 이번 회차 건너뜀 (GPU ${gpuPct ?? '?'}% / 메모리 여유 ${freePct ?? '?'}%)`)
    const row = pending[pending.length - 1]
    await sendFailureAlert({
      userId: row.user_id, date: row.date,
      errorMessage: `맥미니가 바빠 음성 생성을 건너뜀 (GPU ${gpuPct ?? '?'}%, 메모리 여유 ${freePct ?? '?'}%)\n` +
        `GPU 사용 앱: ${topGpu.join(', ') || '확인 불가'}\n메모리 상위: ${topMem.join(', ') || '확인 불가'}\n` +
        '위 앱을 닫으면 다음 예약 시각에 다시 시도합니다.',
    }).catch(() => {})
    return
  }

  let ok = 0, fail = 0
  // 순차 처리 — 동시에 돌리면 모델이 여러 개 올라가 스왑이 터진다
  for (const row of pending) {
    try {
      await processLog(row)
      ok++
    } catch (err) {
      fail++
      logger.error(`[tts-worker] ${row.date} 실패: ${err.message}`)
      await sendFailureAlert({
        userId: row.user_id, date: row.date,
        errorMessage: `로컬 TTS 실패: ${err.message}`,
      }).catch(() => {})
    }
  }
  logger.info(`[tts-worker] 완료 ok=${ok} fail=${fail}`)
}

// 어떤 경로로 끝나든 락은 반드시 푼다
process.on('exit',   releaseLock)
process.on('SIGINT', () => { releaseLock(); process.exit(130) })
process.on('SIGTERM',() => { releaseLock(); process.exit(143) })

main()
  .then(() => { releaseLock(); process.exit(0) })
  .catch(err => { releaseLock(); logger.error(`[tts-worker] FATAL: ${err.message}`); process.exit(1) })
