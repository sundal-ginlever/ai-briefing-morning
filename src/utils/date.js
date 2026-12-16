// src/utils/date.js

/**
 * Returns today's date as "YYYY-MM-DD" in local time.
 */
/**
 * Returns today's date as "YYYY-MM-DD" in the given timezone.
 * Defaults to UTC if no timezone is provided.
 */
export function todaySlug(timezone = 'UTC') {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date())
  } catch (err) {
    // 폴백: 타임존이 잘못된 경우 UTC 사용
    return new Date().toISOString().slice(0, 10)
  }
}

/**
 * Returns a human-readable date string like "April 24, 2025" in the given timezone.
 */
export function todayReadable(timezone = 'UTC') {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year:  'numeric',
      month: 'long',
      day:   'numeric',
    }).format(new Date())
  } catch (err) {
    return new Date().toLocaleDateString('en-US', {
      year:  'numeric',
      month: 'long',
      day:   'numeric',
    })
  }
}

/**
 * "YYYY-MM-DD" 날짜를 "April 24, 2025" 형식으로 바꾼다.
 * 밀린 회차를 나중에 보낼 때 메일 날짜가 보내는 날이 아니라 그 회차의 날짜로 찍히게 하기 위함.
 */
export function readableFromSlug(slug) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(slug ?? ''))
  if (!m) return String(slug ?? '')
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])))
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric',
  }).format(d)
}
