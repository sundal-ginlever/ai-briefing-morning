// src/collector/pool-reader.js
import { config } from '../../config/index.js'
import { logger } from '../utils/logger.js'
import { articleMatches, matchedKeywords } from './keywords.js'
import { fetchPublisherFeeds } from './publisher-feeds.js'

let feedsOnce = null   // 사용자가 여럿이어도 매체에는 실행당 한 번만 요청한다

/** 선정 시각 기준으로 발행 후 이 일수를 넘긴 기사는 뒤로 미룬다. */
export const MAX_ARTICLE_AGE_DAYS = 3

async function getClient() {
  if (!config.supabase.url || !config.supabase.serviceKey) return null
  const { createClient } = await import('@supabase/supabase-js')
  return createClient(config.supabase.url, config.supabase.serviceKey, {
    auth: { persistSession: false },
  })
}

/** Fisher-Yates 셔플 (원본 배열 불변) */
function shuffle(arr) {
  const a = [...arr]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

/**
 * 발행일 기준으로 기사를 나눈다. 각 묶음 안에서는 입력 순서(최신순)를 유지한다.
 *  - fresh  : 발행 후 MAX_ARTICLE_AGE_DAYS 이내 (딱 그 시각까지 포함)
 *  - undated: 발행일이 없거나 읽을 수 없거나 미래 — 나이를 알 수 없어 빼지는 않되 fresh 뒤에 둔다
 *  - stale  : 기한을 넘긴 기사
 */
export function splitByFreshness(articles, now = Date.now()) {
  const maxAge = MAX_ARTICLE_AGE_DAYS * 24 * 60 * 60 * 1000
  const out = { fresh: [], undated: [], stale: [] }
  for (const a of articles) {
    const age = now - Date.parse(a.published_at ?? '')
    if (Number.isNaN(age) || age < 0) out.undated.push(a)
    else if (age <= maxAge)           out.fresh.push(a)
    else                              out.stale.push(a)
  }
  return out
}

/**
 * 고정 5슬롯 편성표. 매일 이 구성대로 기사를 채운다.
 *  - fixed    : 후보 1개, 그대로 사용
 *  - random   : 후보 중 매 생성마다 무작위 순서로 시도(첫 매칭 채택) — 같은 슬롯이라도
 *               고른 후보에 기사가 없으면 같은 주제군 안에서 다음 후보로 자연스럽게 대체됨
 *  - priority : 후보를 나열 순서대로 시도 — 1순위가 없을 때만 2순위로 폴백
 * 슬롯이 전부 실패하면(모든 후보 매칭 0) 그 자리는 비워두고 3단계 AI 큐레이션이 채운다.
 */
const SLOTS = [
  { name: 'AI',       type: 'fixed',    candidates: ['AI'] },
  { name: 'crypto',   type: 'random',   candidates: ['bitcoin', 'ethereum', 'Bitmine'] },
  { name: 'defi',     type: 'random',   candidates: ['DeFi', 'TVL'] },
  { name: 'palantir', type: 'fixed',    candidates: ['palantir'] },
  { name: 'defense',  type: 'priority', candidates: ['erebor', 'Anduril'] },
]

/**
 * news pool에서 최근 24시간 기사를 가져와 선정.
 *  - 키워드 매칭: 단어경계 기준 (부분문자열 오매칭 방지) + 문맥이 필요한 키워드는 keywords.js 규칙 적용,
 *    구글 뉴스가 제목·설명에 붙인 매체 이름은 제외
 *  - 편성: 고정 5슬롯(SLOTS) — 슬롯별 규칙(고정/랜덤/우선순위)대로 후보를 골라 매칭
 *  - 신선도: 발행 후 MAX_ARTICLE_AGE_DAYS일을 넘긴 기사는 슬롯·키워드 분포·AI 폴백에서 모두 제외
 *  - 부족분: AI 큐레이션 폴백 → 그래도 모자라면 남은 기사(오래된 기사는 맨 뒤)를 최신순으로 채움
 *  - 매체 RSS: 같은 키워드에 맞는 기사 중 요약이 있는 매체 RSS 기사를 먼저 쓴다(제목뿐인 기사는 할 말이 적다)
 * 반환: { articles, report, excerpts } — excerpts는 Map(url → { text, kind }). 저장되는 articles에는 글을 넣지 않는다
 */
export async function fetchArticlesFromPool(userId, keywords = [], limit = 5, override = {}) {
  const sb = await getClient()
  if (!sb) throw new Error('Supabase not configured')

  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
  const safeKeywords = (keywords || []).filter(Boolean)

  const report = {
    keywords:             safeKeywords,
    poolTotal:            0,
    keywordDistribution:  {},
    excludedDuplicates:   0,
    stage1Count:          0,
    stage2Count:          0,
    stage2CandidateCount: 0,
    stage2Method:         'none',
    maxAgeDays:           MAX_ARTICLE_AGE_DAYS,
    staleExcluded:        0,   // 오래되어 빠진 기사 수 (채움에 쓴 기사는 제외)
    staleFilled:          0,   // 자리가 모자라 쓴 오래된 기사 수
    undatedCount:         0,
    selected:             [],
  }

  // 0) 7일간 읽은 기사 URL (중복 방지)
  const usedSet = new Set()
  if (userId) {
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString()
    const { data: logsData } = await sb
      .from('a_briefing_logs')
      .select('articles')
      .eq('user_id', userId)
      .gte('created_at', weekAgo)
    if (logsData) {
      for (const row of logsData) {
        if (Array.isArray(row.articles)) {
          for (const a of row.articles) { if (a.url) usedSet.add(a.url) }
        }
      }
    }
  }
  report.excludedDuplicates = usedSet.size

  // 1) 24h pool 전체를 한 번 가져와 메모리에서 선정 (단어경계/라운드로빈을 위해)
  const { data: rawPool, error: poolErr } = await sb
    .from('a_news_pool')
    .select('title, description, source_name, url, published_at')
    .gte('collected_at', since)
    .order('published_at', { ascending: false })
    .limit(1000)

  if (poolErr) throw new Error(`pool fetch failed: ${poolErr.message}`)

  // 매체 RSS 기사는 풀에 저장하지 않고 이번 선정에만 더한다 (풀은 카드뉴스와 함께 쓴다)
  const feeds = config.publisherFeeds ? await (feedsOnce ??= fetchPublisherFeeds()) : { articles: [], excerpts: new Map(), failed: [] }
  report.feedArticles = feeds.articles.length
  report.feedFailed   = feeds.failed
  const poolUrls = new Set((rawPool || []).map(a => a.url))
  const allArticles = [...(rawPool || []), ...feeds.articles.filter(a => !poolUrls.has(a.url))]
    .sort((a, b) => (Date.parse(b.published_at) || 0) - (Date.parse(a.published_at) || 0))

  const { fresh, undated, stale } = splitByFreshness(
    allArticles.filter(a => a.url && !usedSet.has(a.url))
  )
  const pool = [...fresh, ...undated]
  const undatedUrls = new Set(undated.map(a => a.url))
  report.undatedCount = undated.length
  report.poolTotal = (rawPool || []).length

  // 키워드별 분포 (단어경계 + 문맥 규칙 기준)
  for (const k of safeKeywords) {
    report.keywordDistribution[k] = pool.filter(a => articleMatches(a, k)).length
  }

  // 2) 슬롯 편성 — 슬롯마다 규칙(고정/랜덤/우선순위)대로 후보 키워드를 시도해
  //    가장 최신 미사용 기사를 채운다. pool은 이미 최신순(발행일을 모르는 기사는 뒤)이라
  //    첫 매칭이 곧 최신 기사. 요약이 있는 매체 RSS 기사가 있으면 그중 최신을 먼저 쓴다.
  const selectedUrls = new Set()
  let finalArticles = []

  for (const slot of SLOTS) {
    if (finalArticles.length >= limit) break

    const order = slot.type === 'random' ? shuffle(slot.candidates) : slot.candidates
    let picked = null, pickedKw = null
    for (const kw of order) {
      const matches = pool.filter(a => !selectedUrls.has(a.url) && articleMatches(a, kw))
      const match = matches.find(a => feeds.excerpts.has(a.url)) ?? matches[0]
      if (match) { picked = match; pickedKw = kw; break }
    }

    if (picked) {
      selectedUrls.add(picked.url)
      finalArticles.push(picked)
      report.selected.push({
        title:       picked.title,
        url:         picked.url,
        source:      picked.source_name,
        selectedBy:  `slot:${slot.name}`,
        slotKeyword: pickedKw,
        matched:     matchedKeywords(picked, safeKeywords),
        undated:     undatedUrls.has(picked.url),
      })
    } else {
      logger.info(`[pool-reader] slot "${slot.name}" 후보 전부 매칭 실패(${slot.candidates.join('/')}) — AI 큐레이션으로 대체 예정`)
    }
  }

  report.stage1Count = finalArticles.length

  // 3) 부족분 AI 큐레이션 (최신 후보 25개 중 선별)
  if (finalArticles.length < limit) {
    const remaining = limit - finalArticles.length
    const candidates = pool.filter(a => !selectedUrls.has(a.url)).slice(0, 25)

    if (candidates.length > 0) {
      report.stage2CandidateCount = candidates.length
      logger.info(`[pool-reader] Fetched ${candidates.length} candidates. Selecting top ${remaining} via AI...`)

      const normalizedCandidates = candidates.map(a => ({
        title:       a.title,
        description: a.description || '',
        source:      a.source_name,
        url:         a.url,
        publishedAt: a.published_at,
      }))

      let picked = []
      try {
        const { filterTopArticles } = await import('../providers/llm.js')
        const hot = await filterTopArticles(normalizedCandidates, remaining, override)
        picked = hot.map(a => ({
          title:        a.title,
          description:  a.description,
          source_name:  a.source,
          url:          a.url,
          published_at: a.publishedAt,
        }))
        report.stage2Method = 'ai'
      } catch (err) {
        logger.warn(`[pool-reader] AI Curation failed: ${err.message}. Falling back to slicing.`)
        picked = candidates.slice(0, remaining)
        report.stage2Method = 'slice'
      }

      finalArticles.push(...picked)
      report.stage2Count = picked.length
      for (const a of picked) {
        report.selected.push({
          title:      a.title,
          url:        a.url,
          source:     a.source_name,
          selectedBy: report.stage2Method === 'ai' ? 'ai-curation' : 'ai-slice',
          matched:    matchedKeywords(a, safeKeywords),
          undated:    undatedUrls.has(a.url),
        })
      }
    }
  }

  // 4) 그래도 모자라면 짧은 브리핑 대신 남은 기사로 채운다. 오래된 기사는 맨 마지막 수단.
  if (finalArticles.length < limit) {
    const usedUrls = new Set(finalArticles.map(a => a.url))
    const rest = [...pool.map(a => [a, false]), ...stale.map(a => [a, true])]
      .filter(([a]) => !usedUrls.has(a.url))
      .slice(0, limit - finalArticles.length)
    for (const [a, isStale] of rest) {
      finalArticles.push(a)
      if (isStale) report.staleFilled++
      else         report.stage2Count++
      report.selected.push({
        title:       a.title,
        url:         a.url,
        source:      a.source_name,
        selectedBy:  isStale ? 'stale-fill' : 'ai-slice',
        matched:     matchedKeywords(a, safeKeywords),
        undated:     undatedUrls.has(a.url),
        publishedAt: a.published_at,
      })
    }
  }
  report.staleExcluded = stale.length - report.staleFilled

  logger.info(`[pool-reader] Selected ${finalArticles.length} (keyword=${report.stage1Count}, ai=${report.stage2Count}, stale=${report.staleFilled}) | staleExcluded=${report.staleExcluded}, undated=${report.undatedCount}, pool24h=${report.poolTotal}, excludedDup=${report.excludedDuplicates}`)

  const articles = finalArticles.map(a => ({
    title:       a.title,
    description: a.description || '',
    source:      a.source_name,
    url:         a.url,
    publishedAt: a.published_at || null,
  }))

  // 리포트에는 글 대신 자료 종류와 글자 수만 남긴다
  const excerpts = new Map()
  for (const s of report.selected) {
    const e = feeds.excerpts.get(s.url)
    if (!e) continue
    excerpts.set(s.url, e)
    s.material = { kind: e.kind, chars: e.text.length }
  }

  return { articles, report, excerpts }
}
