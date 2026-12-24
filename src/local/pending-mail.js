// src/local/pending-mail.js
// 음성 업로드까지 끝났는데 메일만 실패한 회차를 기억했다가 다음 회차에 메일만 다시 보낸다.
//
// audio_url을 채우는 순간 그 행은 DB 대기열에서 빠지므로, 메일 상태는 맥미니의
// 작은 파일(.pending-mail.json, git 제외)에 따로 둔다. 이 파일에 적힌 회차만
// 다시 보내므로 예전 회차가 뒤늦게 발송될 일은 없다.
//
// 상태:
//   sending : 발송 직전에 기록. 다음 실행 때도 남아 있으면 발송 도중 프로세스가 죽은 것이라
//             이미 도착했을 수 있다 → 중복을 피하려고 다시 보내지 않고 알림만 보낸다.
//   failed  : 발송이 오류로 끝남 → 다시 보낸다.
// 워커 락 안에서만 호출되므로 파일을 동시에 고치는 프로세스는 없다.

import { existsSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { logger } from '../utils/logger.js'

export const MAX_AGE_DAYS = 3

export function loadPending(file) {
  if (!existsSync(file)) return []
  try {
    const entries = JSON.parse(readFileSync(file, 'utf8'))
    if (!Array.isArray(entries)) throw new Error('배열이 아님')
    return entries
  } catch (err) {
    logger.warn(`[pending-mail] 파일이 깨져 ${file}.corrupt로 옮김: ${err.message}`)
    renameSync(file, `${file}.corrupt`)
    return []
  }
}

/** 임시 파일에 쓴 뒤 이름을 바꿔, 도중에 죽어도 반쯤 쓰인 파일이 남지 않게 한다. */
function savePending(file, entries) {
  writeFileSync(`${file}.tmp`, JSON.stringify(entries, null, 2), 'utf8')
  renameSync(`${file}.tmp`, file)
}

function put(file, entry) {
  savePending(file, [...loadPending(file).filter(e => e.id !== entry.id), entry])
}

function remove(file, id) {
  savePending(file, loadPending(file).filter(e => e.id !== id))
}

/** 메일을 보내고 결과를 파일에 남긴다. 실패하면 err.mailFailed=true로 던진다. */
export async function deliverMail(row, { file, send }) {
  const entry = { id: row.id, user_id: row.user_id, date: row.date }
  put(file, { ...entry, state: 'sending' })
  try {
    await send(row)
  } catch (err) {
    put(file, { ...entry, state: 'failed' })
    err.mailFailed = true
    throw err
  }
  remove(file, row.id)
}

const ageDays = (date, today) => (Date.parse(today) - Date.parse(date)) / 86_400_000

/** 남아 있는 메일을 다시 보낸다. 한 건이 실패해도 나머지와 음성 작업은 계속한다. */
export async function retryPendingMail({ file, send, fetchRow, alert, today }) {
  for (const entry of loadPending(file)) {
    const giveUp = async reason => {
      remove(file, entry.id)
      logger.warn(`[pending-mail] ${entry.date} 재발송 중단: ${reason}`)
      await alert({ userId: entry.user_id, date: entry.date, errorMessage: `메일 재발송 중단: ${reason}` })
    }
    try {
      if (entry.state === 'sending') {
        await giveUp('발송 도중 워커가 종료되어 도착 여부를 알 수 없음 (중복 방지를 위해 다시 보내지 않음)')
        continue
      }
      // 날짜를 읽을 수 없는 항목(NaN)도 여기서 걸러진다
      if (!(ageDays(entry.date, today()) <= MAX_AGE_DAYS)) {
        await giveUp(`${MAX_AGE_DAYS}일이 지남`)
        continue
      }
      const row = await fetchRow(entry.id)
      if (!row?.audio_url) {
        await giveUp('DB에서 회차나 음성을 찾을 수 없음')
        continue
      }
      await deliverMail(row, { file, send })
      logger.info(`[pending-mail] ${entry.date} 메일 재발송 완료`)
    } catch (err) {
      logger.error(`[pending-mail] ${entry.date} 메일 재발송 실패: ${err.message}`)
      await Promise.resolve(alert({
        userId: entry.user_id, date: entry.date, errorMessage: `메일 재발송 실패: ${err.message}`,
      })).catch(() => {})
    }
  }
}
