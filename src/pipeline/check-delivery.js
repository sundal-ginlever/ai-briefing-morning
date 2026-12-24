// src/pipeline/check-delivery.js
// 오늘 회차의 음성이 만들어졌는지 확인하고, 없으면 실패 알림을 보낸다.
//
// 맥미니의 tts-worker는 자기 실패는 알리지만, 맥미니가 꺼져 있으면 알릴 주체가 없다.
// 그래서 이 검사는 맥미니가 아니라 GitHub Actions(check-delivery.yml)에서 돈다.
//
// 실행: node src/pipeline/check-delivery.js [--dry-run]   (dry-run은 결과만 출력, 메일 없음)

import { fileURLToPath } from 'url'
import { getActiveUsersToProcess } from '../api/users.js'
import { getAudioStatus }          from '../providers/db.js'
import { sendFailureAlert }        from '../providers/email.js'
import { logger }                  from '../utils/logger.js'
import { todaySlug }               from '../utils/date.js'

const PROBLEMS = {
  missing: '오늘 대본이 DB에 없습니다. GitHub Actions의 Morning Briefing Scheduler 실행 기록을 확인하세요.',
  pending: '대본은 있지만 음성이 없습니다. 맥미니가 켜져 있는지, tts-worker 로그와 GPU를 쓰는 앱을 확인하세요.',
}

/** 활성 사용자별로 오늘 회차를 확인한다. 문제가 있는 건수를 돌려준다. */
export async function checkDelivery({ getUsers, getStatus, alert, today, dryRun }) {
  let problems = 0
  for (const row of await getUsers()) {
    const userId = row.a_user_profiles.id
    const date   = today(row.timezone || 'Asia/Seoul')
    const status = await getStatus(userId, date)   // 'missing' | 'pending' | 'done'
    logger.info(`[check-delivery] user=${userId.slice(0, 8)} ${date}: ${status}`)
    if (status === 'done') continue
    problems++
    if (dryRun) logger.info(`[check-delivery] DRY RUN — 알림 생략: ${PROBLEMS[status]}`)
    else await alert({ userId, date, errorMessage: PROBLEMS[status] })
  }
  return problems
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dryRun = process.argv.includes('--dry-run')
  try {
    const problems = await checkDelivery({
      getUsers: getActiveUsersToProcess, getStatus: getAudioStatus,
      alert: sendFailureAlert, today: todaySlug, dryRun,
    })
    // 알림 메일이 실패해도 눈에 띄도록 Actions 실행 자체도 실패로 남긴다
    process.exit(problems > 0 && !dryRun ? 1 : 0)
  } catch (err) {
    logger.error(`[check-delivery] FATAL: ${err.message}`)
    if (!dryRun) {
      await sendFailureAlert({ userId: null, date: todaySlug('Asia/Seoul'), errorMessage: `발송 확인 실패: ${err.message}` })
    }
    process.exit(1)
  }
}
