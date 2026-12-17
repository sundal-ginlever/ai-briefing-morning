// src/providers/db.js
// Supabase DB 로그 저장. Supabase 미설정 시 gracefully skip.

import { config } from '../../config/index.js'
import { logger }  from '../utils/logger.js'

let _client = null

async function getClient() {
  if (_client) return _client
  if (!config.supabase.url || !config.supabase.serviceKey) return null
  const { createClient } = await import('@supabase/supabase-js')
  _client = createClient(config.supabase.url, config.supabase.serviceKey, {
    auth: { persistSession: false },
  })
  return _client
}

export async function saveBriefingLog(record) {
  const supabase = await getClient()
  if (!supabase) {
    logger.info('[db] Supabase not configured, skipping log')
    return null
  }

  const { data, error } = await supabase.from('a_briefing_logs').insert({
    user_id:      record.userId      ?? null,
    date:         record.date,
    script:       record.script,
    audio_url:    record.audioUrl    ?? null,
    articles:     record.articles,
    llm_provider: record.llmProvider,
    tts_provider: record.ttsProvider,
    duration_ms:  record.durationMs,
    created_at:   new Date().toISOString(),
  }).select('id').single()

  if (error) {
    // 같은 사용자·날짜 행이 이미 있으면(유니크 인덱스 위반) 다른 실행이 먼저 끝낸 것이다.
    // 호출자가 MD를 덮어쓰지 않도록 중복임을 알려 준다.
    if (error.code === '23505') {
      logger.info(`[db] Log already exists for ${record.date} — skipping duplicate`)
      return { duplicate: true }
    }
    // 그 밖의 실패는 조용히 넘기면 안 된다: 행이 없으면 맥미니 워커가 음성·메일을 만들지 않는다.
    throw new Error(`saveBriefingLog failed: ${error.message}`)
  }

  logger.info(`[db] Log saved id=${data.id}`)
  return { id: data.id }
}

// ─── 로컬 TTS 큐 (맥미니 워커용) ──────────────────────────────────────────────
//
// Actions는 뉴스+대본까지만 처리하고 audio_url=null로 로그를 남긴다.
// 맥미니 워커가 그 행을 집어 음성을 만들고 채워 넣는다.
// 맥미니가 꺼져 있던 날도 켜지면 밀린 만큼 따라잡는다.

/**
 * 특정 날짜의 로그가 (audio_url 상태 무관하게) 하나라도 존재하는지 확인.
 * GitHub Actions의 `schedule` 트리거는 베스트 에포트라 드롭될 수 있어 —
 * 대본 자체가 아예 안 만들어진 날인지(재트리거 필요) 판별하는 용도.
 */
export async function hasLogForDate(date) {
  const supabase = await getClient()
  if (!supabase) throw new Error('Supabase not configured')

  const { data, error } = await supabase
    .from('a_briefing_logs')
    .select('id')
    .eq('date', date)
    .limit(1)

  if (error) throw new Error(`hasLogForDate failed: ${error.message}`)
  return (data ?? []).length > 0
}

/**
 * 음성이 아직 없는 브리핑 로그 조회 (오래된 것부터).
 * @param {number} days 며칠 전까지 따라잡을지
 */
export async function getPendingAudioLogs(days = 3) {
  const supabase = await getClient()
  if (!supabase) throw new Error('Supabase not configured')

  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  const { data, error } = await supabase
    .from('a_briefing_logs')
    .select('id, user_id, date, script, articles, audio_url, created_at')
    .is('audio_url', null)
    .gte('date', since)
    .order('date', { ascending: true })

  if (error) throw new Error(`getPendingAudioLogs failed: ${error.message}`)
  return data ?? []
}

/**
 * 음성 생성 완료 후 audio_url 채우기.
 * durationMs를 함께 갱신하지 않으면 RSS 피드의 itunes:duration이
 * skipAudio 단계에서 저장된 값(대본 생성까지의 소요시간)으로 남아
 * 실제 오디오 길이와 어긋난다.
 */
export async function updateLogAudio(logId, audioUrl, ttsProvider = 'vibevoice', durationMs = null) {
  const supabase = await getClient()
  if (!supabase) throw new Error('Supabase not configured')

  const patch = { audio_url: audioUrl, tts_provider: ttsProvider }
  if (durationMs != null) patch.duration_ms = durationMs

  const { error } = await supabase
    .from('a_briefing_logs')
    .update(patch)
    .eq('id', logId)

  if (error) throw new Error(`updateLogAudio failed: ${error.message}`)
  logger.info(`[db] audio_url 갱신 id=${logId}`)
}

// email_sent_at 열은 migrations/010에서 추가된다. 마이그레이션 전에는 열이 없으므로
// 해당 오류(42703, undefined column)는 경고만 남기고 기존 동작을 유지한다.
const UNDEFINED_COLUMN = '42703'

/**
 * 음성은 있는데 메일이 아직 안 나간 로그 조회 (메일 재시도용, 오래된 것부터).
 * @param {number} days 며칠 전까지 볼지
 */
export async function getUnsentEmailLogs(days = 3) {
  const supabase = await getClient()
  if (!supabase) throw new Error('Supabase not configured')

  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
  const { data, error } = await supabase
    .from('a_briefing_logs')
    .select('id, user_id, date, script, articles, audio_url')
    .not('audio_url', 'is', null)
    .is('email_sent_at', null)
    .gte('date', since)
    .order('date', { ascending: true })

  if (error) {
    if (error.code === UNDEFINED_COLUMN) {
      logger.warn('[db] email_sent_at 열이 없어 메일 재시도를 건너뜀 (migrations/010 적용 필요)')
      return []
    }
    throw new Error(`getUnsentEmailLogs failed: ${error.message}`)
  }
  return data ?? []
}

/** 메일 발송 완료 표시. 열이 아직 없으면 경고만 남긴다. */
export async function markEmailSent(logId) {
  const supabase = await getClient()
  if (!supabase || !logId) return

  const { error } = await supabase
    .from('a_briefing_logs')
    .update({ email_sent_at: new Date().toISOString() })
    .eq('id', logId)

  if (error) {
    if (error.code === UNDEFINED_COLUMN) {
      logger.warn('[db] email_sent_at 열이 없어 발송 표시를 건너뜀 (migrations/010 적용 필요)')
      return
    }
    throw new Error(`markEmailSent failed: ${error.message}`)
  }
}

/** 수신 이메일 결정 — delivery_email 우선, 없으면 계정 이메일. */
export async function getRecipientEmail(userId) {
  const supabase = await getClient()
  if (!supabase || !userId) return null

  const { data: settings } = await supabase
    .from('a_user_settings').select('delivery_email').eq('user_id', userId).maybeSingle()
  if (settings?.delivery_email) return settings.delivery_email

  const { data: profile } = await supabase
    .from('a_user_profiles').select('email').eq('id', userId).maybeSingle()
  return profile?.email ?? null
}
