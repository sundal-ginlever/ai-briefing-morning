// src/pipeline/check-delivery.js
// 오늘 회차의 음성이 만들어졌는지 확인하고, 없으면 실패 알림을 보낸다.
//
// 맥미니의 tts-worker는 자기 실패는 알리지만, 맥미니가 꺼져 있으면 알릴 주체가 없다.
// 그래서 이 검사는 맥미니가 아니라 GitHub Actions(check-delivery.yml)에서 돈다.
// 예약 실행이 자주 늦거나 빠져 하루 여러 번 걸어 두므로, 너무 이르면 바로 끝내고
// 알림 메일은 하루(KST) 한 통만 보낸다.
//
// 실행: node src/pipeline/check-delivery.js [--dry-run]
//   dry-run은 시각과 상관없이 상태만 출력한다 (메일 없음, 항상 종료 코드 0)

import { appendFileSync, writeFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { getActiveUsersToProcess } from '../api/users.js'
import { getAudioStatus }          from '../providers/db.js'
import { sendFailureAlert }        from '../providers/email.js'
import { logger }                  from '../utils/logger.js'
import { todaySlug }               from '../utils/date.js'

/** 이 시각(KST) 전에는 확인하지 않는다. 맥미니의 08:00 회차가 GPU 대기까지 35분쯤 걸릴 수 있다. */
export const EARLIEST_KST = '08:45'

const PROBLEMS = {
  missing: '오늘 대본이 DB에 없습니다. GitHub Actions의 Morning Briefing Scheduler 실행 기록을 확인하세요.',
  pending: '대본은 있지만 음성이 없습니다. 맥미니가 켜져 있는지, tts-worker 로그와 GPU를 쓰는 앱을 확인하세요.',
}

export function isTooEarly(now = new Date()) {
  const kst = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(now)
  return kst < EARLIEST_KST
}

/** 오늘 알림을 보낸 실행이 남긴 아티팩트가 있는지 GitHub에 묻는다. 확인하지 못하면 예외. */
export async function wasAlertSent(date, env = process.env) {
  const { GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_API_URL = 'https://api.github.com' } = env
  if (!GITHUB_TOKEN || !GITHUB_REPOSITORY) throw new Error('GITHUB_TOKEN/GITHUB_REPOSITORY 없음')

  const res = await fetch(
    `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/actions/artifacts?name=alert-sent-${date}&per_page=1`,
    { headers: { Authorization: `Bearer ${GITHUB_TOKEN}`, Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(10_000) },
  )
  if (!res.ok) throw new Error(`GitHub API ${res.status}`)
  const { total_count: count } = await res.json()
  if (typeof count !== 'number') throw new Error('GitHub API 응답 형식이 다름')
  return count > 0
}

/** 워크플로의 다음 단계가 아티팩트를 올리도록 날짜를 넘긴다. */
function markAlertSent(date, env = process.env) {
  if (!env.GITHUB_OUTPUT) return
  writeFileSync('alert-sent.txt', `${date}\n`)
  appendFileSync(env.GITHUB_OUTPUT, `alert_date=${date}\n`)
}

/** 활성 사용자별로 오늘 회차를 확인해 문제가 있는 것만 돌려준다. */
export async function findProblems({ getUsers, getStatus, today }) {
  const problems = []
  for (const row of await getUsers()) {
    const userId = row.a_user_profiles.id
    const date   = today(row.timezone || 'Asia/Seoul')
    const status = await getStatus(userId, date)   // 'missing' | 'pending' | 'done'
    logger.info(`[check-delivery] user=${userId.slice(0, 8)} ${date}: ${status}`)
    if (status !== 'done') problems.push({ userId, message: PROBLEMS[status] })
  }
  return problems
}

/**
 * 종료 코드를 돌려준다. 새 문제를 알렸거나 알리는 데 실패하면 1(Actions 실행도 실패로 남김),
 * 정상·이른 시각·이미 알린 날은 0 (실패로 남기면 GitHub의 실패 메일이 실행마다 또 온다).
 */
export async function checkDelivery({ getUsers, getStatus, alert, alreadyAlerted, markAlerted, today, now, dryRun }) {
  if (!dryRun && isTooEarly(now)) {
    logger.info(`[check-delivery] ${EARLIEST_KST} KST 전 — 확인하지 않고 종료`)
    return 0
  }

  let problems
  try {
    problems = await findProblems({ getUsers, getStatus, today })
  } catch (err) {
    logger.error(`[check-delivery] 확인 실패: ${err.message}`)
    problems = [{ userId: null, message: `발송 확인 실패: ${err.message}` }]
  }
  if (problems.length === 0) return 0

  // 사용자가 여럿이어도 메일은 한 통
  const errorMessage = problems.length === 1
    ? problems[0].message
    : problems.map(p => `[${p.userId.slice(0, 8)}] ${p.message}`).join('\n')
  if (dryRun) {
    logger.info(`[check-delivery] DRY RUN — 알림 생략: ${errorMessage}`)
    return 0
  }

  const date = today('Asia/Seoul')
  try {
    if (await alreadyAlerted(date)) {
      logger.info(`[check-delivery] ${date} 알림은 이미 보냄 — 다시 보내지 않음`)
      return 0
    }
  } catch (err) {
    // 모르면 보낸다. 알림이 겹치는 편이 조용히 지나가는 것보다 낫다.
    logger.warn(`[check-delivery] 이전 알림 확인 실패(${err.message}) — 알림을 보냄`)
  }

  const sent = await alert({ userId: problems.length === 1 ? problems[0].userId : null, date, errorMessage })
  // 메일이 실패했으면 표시를 남기지 않아 다음 실행이 다시 시도한다
  if (sent) markAlerted(date)
  return 1
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(await checkDelivery({
    getUsers: getActiveUsersToProcess, getStatus: getAudioStatus, alert: sendFailureAlert,
    alreadyAlerted: wasAlertSent, markAlerted: markAlertSent,
    today: todaySlug, now: new Date(), dryRun: process.argv.includes('--dry-run'),
  }))
}
