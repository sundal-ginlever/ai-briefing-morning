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
 * "YYYY-MM-DD" → "April 24, 2025". 밀린 회차의 메일에 보내는 날이 아니라
 * 그 회차의 날짜를 찍기 위한 것. 형식이 다르면 받은 값을 그대로 돌려준다.
 */
export function readableFromSlug(slug) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(slug ?? ''))) return String(slug ?? '')
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric',
  }).format(new Date(`${slug}T00:00:00Z`))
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
