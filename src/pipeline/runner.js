// src/pipeline/runner.js  (Phase 3 — 병렬 실행 + 뉴스 캐싱)
// 단일 실행 or 전체 사용자 스케줄 실행 모두 지원.
//
// 실행 방법:
//   node src/pipeline/runner.js                  → 전체 활성 사용자 실행
//   node src/pipeline/runner.js --dry-run        → 뉴스 수집만
//   node src/pipeline/runner.js --user=<userId>  → 특정 사용자만

import { fetchNews }           from './news.js'
import { generateScript }      from '../providers/llm.js'
import { synthesizeSpeech }    from '../providers/tts.js'
import { saveAudio }           from '../providers/storage.js'
import { sendBriefingEmail, sendFailureAlert } from '../providers/email.js'
import { saveBriefingLog }     from '../providers/db.js'
import { logger }              from '../utils/logger.js'
import { todaySlug, todayReadable } from '../utils/date.js'
import {
  getActiveUsersToProcess,
  hasLogForDate,
  getUserSettings,
  settingsToOverride,
} from '../api/users.js'
import { findUnsupportedNumbers } from './number-check.js'
import { fetchArticlesFromPool } from '../collector/pool-reader.js'
import { fetchPermittedArticles } from '../collector/permitted.js'
import { buildCredits } from '../utils/credits.js'
import { config } from '../../config/index.js'

const isDryRun   = process.argv.includes('--dry-run')
const targetUser = process.argv.find(a => a.startsWith('--user='))?.split('=')[1]

// 음성 합성·발송을 건너뛰고 대본까지만 만드는 모드.
// GitHub Actions 러너는 맥미니의 로컬 VibeVoice에 접근할 수 없으므로
// Actions는 여기까지만 하고, audio_url=null 로그를 큐 삼아
// 맥미니 워커(src/local/tts-worker.js)가 음성과 발송을 맡는다.
const skipAudio = process.argv.includes('--skip-audio') || process.env.SKIP_AUDIO === 'true'

// ─── Phase 3: 동시성 제어 상수 ──────────────────────────────────────────────
const MAX_CONCURRENCY = parseInt(process.env.MAX_CONCURRENCY ?? '5', 10)

// 예약 시각보다 몇 시간까지 늦게 실행돼도 따라잡기(catch-up)를 허용할지.
// GitHub Actions는 cron이 '30 */2 * * *'(2시간)여도 부하 시 예약 실행을 상시 누락시켜
// 실측 간격이 3.5~4시간, 때론 6시간 이상 벌어진다. 허용치가 실제 간격보다 좁으면
// 그 공백이 배송 창을 통째로 삼켜 그날 브리핑이 통으로 누락된다(2026-08-06 사례).
// 중복 발송은 hasLogForDate가 막으므로 넉넉히 잡는 편이 안전하다.
const CATCHUP_HOURS = parseInt(process.env.SCHEDULE_CATCHUP_HOURS ?? '6', 10)

// ─── 단일 사용자 파이프라인 ───────────────────────────────────────────────────

export async function runPipeline({ userId = null, override = {}, forceDate = null } = {}) {
  const startTime = Date.now()
  const date      = forceDate || todaySlug(override.schedule?.timezone || 'UTC')
  const dateLabel = todayReadable(override.schedule?.timezone || 'UTC')
  const userTag   = userId ? `[user:${userId.slice(0,8)}]` : '[default]'

  logger.info(`=== Briefing Pipeline ${userTag} === ${dateLabel} ${isDryRun ? '[DRY RUN]' : ''}`)

  const newsOpts     = override.news     ?? {}
  const briefingOpts = override.briefing ?? {}
  const emailTo      = override.email?.to || config.email.to

  // LLM/TTS 설정은 override 객체째로 generateScript/synthesizeSpeech에 넘어간다
  // (여기서 따로 풀어 쓰던 변수가 있었으나 아무도 읽지 않아 제거).

  // Step 1 — 뉴스 수집 (pool 우선, 폴백: 실시간 호출)
  logger.info(`${userTag} [1/8] Fetching news`)
  let articles
  let selectionReport = null
  const limit = newsOpts.pageSize ?? 5
  if (config.news.sources === 'permitted') {
    // 약관이 제한하는 기존 출처로 되돌아가지 않는다. 기사가 모자라면 짧게, 하나도 없으면 실패로 알린다.
    ({ articles, report: selectionReport } = await fetchPermittedArticles(userId, newsOpts.keywords, limit, override))
    logger.info(`${userTag} Using ${articles.length} articles from permitted sources`)
  } else try {
    const poolResult = await fetchArticlesFromPool(userId, newsOpts.keywords, limit, override)
    articles        = poolResult.articles
    selectionReport = poolResult.report
    if (articles.length > 0) {
      logger.info(`${userTag} Using ${articles.length} articles from news pool`)
    } else {
      throw new Error('Pool empty')
    }
  } catch (e) {
    logger.info(`${userTag} Pool unavailable (${e.message}), falling back to live fetch`)
    articles        = await fetchNews(newsOpts)
    selectionReport = { fallback: true, reason: e.message, keywords: newsOpts.keywords || [] }
  }
  if (articles.length === 0) throw new Error('No articles available')
  if (config.news.sources === 'compare') {
    // 비교는 리포트용이라 실패해도 방송에 영향을 주지 않는다
    try {
      const { report } = await fetchPermittedArticles(userId, newsOpts.keywords, limit, override, { curate: false })
      selectionReport.comparison = report
      report.selected.forEach((s, i) => logger.info(`  [compare] ${i+1}. ${s.title}`))
    } catch (err) {
      selectionReport.comparison = { error: err.message }
      logger.warn(`${userTag} 새 출처 비교 실패: ${err.message}`)
    }
  }
  articles.forEach((a, i) => logger.info(`  ${i+1}. ${a.title}`))

  if (isDryRun) {
    logger.info(`${userTag} DRY RUN done`)
    return { userId, articles }
  }

  // Step 2
  logger.info(`${userTag} [2/8] Generating script`)
  const script = await generateScript(articles, override)
  logger.info(`${userTag} Script: "${script.slice(0,80)}..."`)
  // 경고만 한다 — 검사가 틀려도 브리핑은 나가야 한다
  let unsupportedNumbers = null
  try {
    unsupportedNumbers = findUnsupportedNumbers(script, articles)
    if (unsupportedNumbers.length > 0) logger.warn(`${userTag} 기사 자료에 없는 숫자: ${unsupportedNumbers.join(', ')}`)
  } catch (err) {
    logger.warn(`${userTag} 숫자 확인 실패: ${err.message}`)
  }

  // Step 3~5 — 음성 합성·저장·발송.
  // skipAudio면 전부 건너뛰고 audio_url=null로 로그만 남긴다.
  // 맥미니 워커가 그 행을 집어 로컬 VibeVoice로 음성을 만들고 발송한다.
  let audioUrl = null
  if (skipAudio) {
    logger.info(`${userTag} [3-5/8] Skipping audio & email — 맥미니 로컬 TTS 워커가 처리`)
  } else {
    logger.info(`${userTag} [3/8] Synthesizing audio`)
    // 혹시 남아있을 [PAUSE] 토큰은 마침표로 치환(말줄임표는 Gemini TTS가 속삭이는 pause로 과장 해석함)
    const ttsScript   = script.replace(/\[PAUSE\]/gi, '. ').replace(/[ \t]{2,}/g, ' ').trim()
    const audioBuffer = await synthesizeSpeech(ttsScript, override)

    logger.info(`${userTag} [4/8] Saving audio`)
    const filename = userId ? `${userId.slice(0,8)}-${date}.mp3` : `${date}.mp3`
    audioUrl = await saveAudio(audioBuffer, filename)

    logger.info(`${userTag} [5/8] Sending email to ${emailTo}`)
    await sendBriefingEmail({ audioUrl, script, headlines: articles.map(a => a.title), credits: buildCredits(articles), date: dateLabel, to: emailTo })
  }

  // Step 6
  logger.info(`${userTag} [6/8] Saving log`)
  const durationMs = Date.now() - startTime
  // 저장 실패는 예외로 올라가 알림·실패 종료로 이어진다. MD보다 먼저 저장해야
  // '대본 파일만 있고 음성·메일은 없는 날'이 생기지 않는다.
  const saved = await saveBriefingLog({ userId, date, script, audioUrl, articles,
    llmProvider: override.llm?.provider ?? config.llm.provider,
    // skipAudio면 아직 합성 전이므로 실제 제공자는 워커가 채운다
    ttsProvider: skipAudio ? 'pending' : (override.tts?.provider ?? config.tts.provider),
    durationMs })

  if (saved?.duplicate) {
    // 먼저 끝난 실행의 대본이 DB·메일에 쓰이므로 MD를 덮어쓰지 않는다
    logger.info(`${userTag} ${date} 이미 처리됨 — MD 저장 없이 종료`)
    return { userId, articles, duplicate: true }
  }

  // Step 7: GitHub 동기화를 위한 로컬 MD 저장 (옵시디언 연동용)
  logger.info(`${userTag} [7/8] Saving MD locally for GitHub Sync`)
  const mdFilename = userId ? `${userId.slice(0,8)}-${date}.md` : `${date}.md`
  try {
    const { writeFileSync, mkdirSync } = await import('fs')
    const { join } = await import('path')
    const outDir = join(process.cwd(), 'briefings')
    mkdirSync(outDir, { recursive: true })
    writeFileSync(join(outDir, mdFilename), script, 'utf8')
    logger.info(`${userTag} Saved ${mdFilename} to briefings/`)
  } catch (err) {
    logger.warn(`${userTag} Failed to save MD locally: ${err.message}`)
  }

  // Step 8: 선정 검증 리포트 저장 (briefings/_reports/, 옵시디언 동기화용)
  logger.info(`${userTag} [8/8] Saving selection report`)
  try {
    const { buildSelectionReport } = await import('./selection-report.js')
    const md = buildSelectionReport({ report: selectionReport, articles, userId, date, dateLabel, unsupportedNumbers })
    const { writeFileSync, mkdirSync } = await import('fs')
    const { join } = await import('path')
    const repDir = join(process.cwd(), 'briefings', '_reports')
    mkdirSync(repDir, { recursive: true })
    const repName = userId ? `${userId.slice(0,8)}-${date}-report.md` : `${date}-report.md`
    writeFileSync(join(repDir, repName), md, 'utf8')
    logger.info(`${userTag} Saved selection report ${repName}`)
  } catch (err) {
    logger.warn(`${userTag} Failed to save selection report: ${err.message}`)
  }

  logger.info(`${userTag} Done in ${(durationMs/1000).toFixed(1)}s`)
  return { userId, articles, script, audioUrl, durationMs }
}

// ─── Phase 3: 동시성 제어 병렬 실행기 ─────────────────────────────────────────

/**
 * 최대 concurrency개의 작업을 동시에 실행하는 풀 방식 병렬 처리기.
 * Promise.allSettled만으로는 동시성 제한이 불가능하므로
 * 세마포어 패턴을 직접 구현합니다.
 *
 * @param {Array<() => Promise>} tasks   - 실행할 async 함수 배열
 * @param {number} concurrency           - 최대 동시 실행 수
 * @returns {Promise<Array<{status, value?, reason?}>>}
 */
async function runWithConcurrency(tasks, concurrency) {
  const results = new Array(tasks.length)
  let nextIndex = 0

  async function worker() {
    while (nextIndex < tasks.length) {
      const idx = nextIndex++
      try {
        results[idx] = { status: 'fulfilled', value: await tasks[idx]() }
      } catch (err) {
        results[idx] = { status: 'rejected', reason: err }
      }
    }
  }

  // 워커를 concurrency개만큼 생성하여 병렬 실행
  const workers = Array.from(
    { length: Math.min(concurrency, tasks.length) },
    () => worker()
  )
  await Promise.all(workers)
  return results
}

// ─── 멀티유저 스케줄 (Phase 4: 지연 실행 대응 & 중복 방지) ──────────────────────

export async function runScheduledUsers() {
  const schedulerStart = Date.now()
  const hourUtc = new Date().getUTCHours()
  logger.info(`[scheduler] UTC hour=${hourUtc} | concurrency=${MAX_CONCURRENCY}`)

  let candidates
  try {
    candidates = await getActiveUsersToProcess()
  } catch (err) {
    // 여기서 조용히 끝내면 그날 브리핑이 알림 없이 빠진다 → CLI의 FATAL 처리(알림·종료코드 1)로 넘긴다
    throw new Error(`Failed to get candidates from DB: ${err.message}`)
  }

  if (!candidates || candidates.length === 0) {
    logger.info(`[scheduler] No active scheduled users found.`)
    return { ok: 0, fail: 0 }
  }

  // 2) 조건 필터링: (1) 지연 허용 범위 내인가? (2) 오늘 이미 받았는가?
  const usersToRun = []
  const checkFailures = []  // 조회 실패한 사용자 — 나머지 사용자는 계속 진행한다
  for (const row of candidates) {
    const userId = row.a_user_profiles.id
    const userTz = row.timezone || 'Asia/Seoul'
    const date   = todaySlug(userTz) // 사용자 시간대 기준 날짜 계산
    
    // CATCHUP_HOURS 이내로 늦은 경우 허용 (예: 스케줄이 23시이고 현재가 1시이면 diff=2)
    const diffHours = (hourUtc - row.schedule_hour_utc + 24) % 24

    if (diffHours >= 0 && diffHours <= CATCHUP_HOURS) {
      let alreadyDone
      try {
        alreadyDone = await hasLogForDate(userId, date)
      } catch (err) {
        checkFailures.push({ userId, message: err.message })
        continue
      }
      if (!alreadyDone) {
        usersToRun.push({ ...row, calculatedDate: date })
      } else {
        logger.info(`[scheduler] Skipping userId=${userId.slice(0,8)} — already processed for ${date} (${userTz})`)
      }
    } else {
      // 3시간 이상 차이나면 실행할 시간이 아님
      logger.info(`[scheduler] Skipping userId=${userId.slice(0,8)} — schedule=${row.schedule_hour_utc} UTC, now=${hourUtc} UTC (diff=${diffHours}h > catchup=${CATCHUP_HOURS}h)`)
    }
  }

  if (usersToRun.length === 0 && checkFailures.length === 0) {
    logger.info(`[scheduler] All candidates already processed.`)
    return { ok: 0, fail: 0 }
  }

  logger.info(`[scheduler] Running ${usersToRun.length} user(s) pending for their respective dates`)

  // 3) 태스크 생성 및 실행
  const tasks = usersToRun.map(row => {
    const profile  = row.a_user_profiles
    const override = settingsToOverride(row)
    // delivery_email 미설정 시 계정 이메일로 폴백 (/api/run 핸들러와 동일한 처리)
    if (!override.email?.to) override.email = { ...override.email, to: profile.email }
    return () => runPipeline({
      userId:   profile.id,
      override,
      forceDate: row.calculatedDate // 미리 계산된 날짜 전달
    })
  })

  const results = await runWithConcurrency(tasks, MAX_CONCURRENCY)

  // 결과 집계
  const failures = [
    ...checkFailures,
    ...results.flatMap((r, i) => r.status === 'rejected'
      ? [{ userId: usersToRun[i].a_user_profiles.id, message: r.reason?.message || String(r.reason) }]
      : []),
  ]
  const ok   = results.filter(r => r.status === 'fulfilled').length
  const fail = failures.length

  // 실패한 유저 상세 로깅 + 알림
  const alertDate = new Date().toISOString().slice(0, 10)
  await Promise.allSettled(failures.map(({ userId, message }) => {
    logger.error(`[scheduler] Failed userId=${userId}: ${message}`)
    return sendFailureAlert({ userId, errorMessage: message, date: alertDate })
  }))

  const totalDuration = ((Date.now() - schedulerStart) / 1000).toFixed(1)
  logger.info(`[scheduler] ok=${ok} fail=${fail} | total=${totalDuration}s`)
  return { ok, fail }
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

if (process.argv[1].endsWith('runner.js')) {
  const run = async () => {
    if (targetUser) {
      const settings = await getUserSettings(targetUser)
      await runPipeline({ userId: targetUser, override: settingsToOverride(settings) })
    } else if (isDryRun) {
      await runPipeline()
    } else {
      // 사용자별 알림은 이미 나갔다. Actions 실행도 실패로 보이게 종료코드만 1로 둔다.
      const { fail } = await runScheduledUsers()
      if (fail > 0) process.exit(1)
    }
  }
  run().then(() => process.exit(0)).catch(async err => {
    logger.error(`FATAL: ${err.message}`)
    const alertDate = new Date().toISOString().slice(0, 10)
    await sendFailureAlert({ userId: targetUser ?? null, errorMessage: err.message, date: alertDate }).catch(() => {})
    process.exit(1)
  })
}
