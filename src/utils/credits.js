// src/utils/credits.js
// 출처 표시. credit이 붙은 기사(허용 출처·GNews)만 대상이라 기존 방송에는 아무것도 나오지 않는다.

export const CREDITS_NOTE = 'Stories were shortened and rewritten by AI. The sources do not endorse this briefing.'

/** 저장된 기사 목록 → [{ title, url, by, license, licenseUrl }] */
export function buildCredits(articles) {
  if (!Array.isArray(articles)) return []
  return articles.filter(a => a?.credit && /^https?:\/\//.test(a.url || '')).map(({ title, url, credit: c }) => ({
    title, url,
    by:         [c.author, c.by].filter(Boolean).join(', ') + (c.via ? ` (via ${c.via})` : ''),
    license:    c.license ?? null,
    licenseUrl: c.licenseUrl ?? null,
  }))
}

export function creditText({ title, url, by, license, licenseUrl }) {
  return `"${title}" — ${by}. ${url}${license ? ` [${license}: ${licenseUrl}]` : ''}`
}
