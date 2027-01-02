// src/local/segments.js
// 이어 만들기용 세그먼트 보관 폴더(.tts-segments/<회차>/) 정리.
// 파일을 쓰고 검증하는 쪽은 scripts/segment_store.py다.

import { existsSync, readdirSync, rmSync, statSync } from 'fs'
import { join } from 'path'
import { logger } from '../utils/logger.js'

export const MAX_AGE_DAYS = 3

/** 음성 등록이 끝난 회차의 세그먼트 삭제. 실패해도 회차 처리는 계속한다. */
export function clearSegments(dir) {
  try { rmSync(dir, { recursive: true, force: true }) }
  catch (err) { logger.warn(`[segments] 삭제 실패: ${err.message}`) }
}

/** 3일 지난 파일(쓰다 만 임시 파일 포함)과 빈 폴더 삭제. */
export function pruneSegments(root, now = Date.now()) {
  if (!existsSync(root)) return
  try {
    for (const name of readdirSync(root)) {
      const dir = join(root, name)
      if (!statSync(dir).isDirectory()) continue
      for (const f of readdirSync(dir)) {
        if (now - statSync(join(dir, f)).mtimeMs > MAX_AGE_DAYS * 86_400_000) rmSync(join(dir, f), { force: true })
      }
      if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true })
    }
  } catch (err) { logger.warn(`[segments] 정리 실패: ${err.message}`) }
}
