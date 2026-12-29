// src/collector/permitted.js
// 재사용이 허용된 출처와 GNews에서 기사를 모아 고른다 (BRIEFING_SOURCES=compare|permitted).
//
// 여기서 모은 기사는 a_news_pool에 저장하지 않는다. 카드뉴스(26_card-news)가 그 테이블의 모든 행을
// 출처 구분 없이 후보로 읽기 때문이다. 저장하면 GNews 무료 플랜(비상업용)의 기사와 논문이
// 카드뉴스로 흘러간다. 그래서 대본을 만들 때 한 번 읽어 메모리에서만 쓴다.
//
// 약관 확인일 2026-12-29. 출처를 더하거나 바꾸면 그 출처의 약관을 먼저 읽을 것.

import { config } from '../../config/index.js'
import { logger } from '../utils/logger.js'
import { articleMatches } from './keywords.js'
import { parseFeedItems, htmlToText } from './sources/rss.js'
import { loadUsedUrls, selectArticles, MAX_ARTICLE_AGE_DAYS, SLOTS } from './pool-reader.js'

const USER_AGENT     = 'news-briefing-reader/1.0'
const TIMEOUT_MS     = 15_000
const MATERIAL_CHARS = 1200   // 대본에 넘길 글의 최대 길이
const LEAD_CHARS     = 300    // 긴 글은 앞부분에 키워드가 있어야 그 주제로 본다
const MAX_PAPERS     = 10
const MAX_FEED_DAYS  = 7      // 몇 달 치가 실린 피드가 있다. 기사 풀 보관 기간과 같게 둔다

const CC_BY_4 = { license: 'CC BY 4.0', licenseUrl: 'https://creativecommons.org/licenses/by/4.0/' }

/** 출처별 피드는 한 번 실행에 한 번만 읽는다. */
export const PERMITTED_FEEDS = [
  {
    name: 'EFF', url: 'https://www.eff.org/rss/updates.xml',
    publisher: 'the Electronic Frontier Foundation',
    credit: { by: 'Electronic Frontier Foundation', ...CC_BY_4 },
    skip: item => /EFFector/.test(item.title),   // 여러 글을 묶은 뉴스레터
  },
  {
    name: 'GOV.UK', url: 'https://www.gov.uk/search/news-and-communications.atom?keywords=artificial+intelligence&order=updated-newest',
    publisher: 'the UK government',
    credit: {
      by: 'GOV.UK',
      license: 'Contains public sector information licensed under the Open Government Licence v3.0',
      licenseUrl: 'https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/',
    },
  },
  {
    name: 'EU Digital Strategy', url: 'https://digital-strategy.ec.europa.eu/en/rss.xml',
    publisher: 'the European Commission',
    credit: { by: 'European Union', ...CC_BY_4 },
    ignoreAuthor: true,   // 피드의 글쓴이는 CMS 계정 이름이다
  },
  {
    name: 'NIST', url: 'https://www.nist.gov/news-events/news/rss.xml',
    publisher: 'the National Institute of Standards and Technology',
    credit: { by: 'National Institute of Standards and Technology' },
  },
  {
    name: 'Federal Reserve', url: 'https://www.federalreserve.gov/feeds/press_all.xml',
    publisher: 'the Federal Reserve Board',
    credit: { by: 'Board of Governors of the Federal Reserve System' },
  },
  {
    name: 'Bitcoin Optech', url: 'https://bitcoinops.org/feed.xml',
    publisher: 'Bitcoin Optech',
    credit: { by: 'Bitcoin Optech' },
    skip: item => /podcast/i.test(item.title),   // 뉴스레터 해설 방송 안내문
  },
  {
    // 제목·초록 같은 메타데이터만 CC0. 논문 본문은 쓰지 않는다. 주말·휴일에는 피드가 빈다.
    name: 'arXiv', url: 'https://rss.arxiv.org/rss/cs.AI', paper: true,
    publisher: 'a research paper on arXiv',
    credit: { by: 'arXiv', license: 'metadata CC0 1.0', licenseUrl: 'https://creativecommons.org/publicdomain/zero/1.0/' },
    // 새 논문만. 제목에 AI가 있어야 방송 주제로 본다
    skip: item => !/Announce Type:\s*new\b/i.test(item.description) || !articleMatches({ title: item.title }, 'AI'),
    clean: text => text.replace(/^[\s\S]*?Abstract:\s*/i, ''),
  },
]

const GNEWS_URL = 'https://gnews.io/api/v4/search'
/**
 * GNews 무료 한도는 하루 100회다. 한 번 실행에 이 6회만 쓰고 재시도하지 않는다.
 * 예약 실행은 하루 12번이고 맥미니 재실행이 1번이라, 매번 대본을 만들어도 78회다.
 */
export const GNEWS_QUERIES = [
  'AI', 'bitcoin OR ethereum OR Bitmine', 'DeFi OR (TVL AND (crypto OR blockchain))',
  'palantir', 'erebor', 'Anduril',
]

function truncate(text, max = MATERIAL_CHARS) {
  if (text.length <= max) return text
  const cut = text.slice(0, max)
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('? '), cut.lastIndexOf('! '))
  return end > max / 3 ? cut.slice(0, end + 1) : cut.slice(0, cut.lastIndexOf(' '))
}

/** 본문이 HTML이면 문단만 이어 붙인다 (EU 피드는 글쓴이·날짜·이미지 태그가 앞에 붙는다). */
function materialText(html) {
  const paragraphs = [...html.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)].map(m => htmlToText(m[1])).filter(Boolean)
  return paragraphs.length > 0 ? paragraphs.join(' ') : htmlToText(html)
}

/** 읽을 수 없는 발행일은 비워 둔다 (선정에서 '발행일 모름'으로 뒤로 밀린다). */
function toIso(value) {
  const t = Date.parse(value || '')
  return Number.isNaN(t) ? null : new Date(t).toISOString()
}

async function fetchFeed(feed) {
  const res = await fetch(feed.url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  let items = parseFeedItems(await res.text()).filter(i => i.title && i.link && !feed.skip?.(i))
  if (feed.paper) items = items.slice(0, MAX_PAPERS)
  return items.map(item => {
    const text = materialText(item.description)
    return {
      title:        item.title,
      description:  truncate(feed.clean ? feed.clean(text) : text),
      source_name:  feed.publisher,
      url:          item.link,
      published_at: toIso(item.pubDate),
      feed:         feed.name,
      paper:        Boolean(feed.paper),
      priority:     feed.paper ? 1 : 0,
      credit:       { ...feed.credit, ...(item.author && !feed.ignoreAuthor ? { author: item.author } : {}) },
    }
  })
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

/**
 * GNews 제목 검색. 언론사 글의 권리는 언론사에 있으므로 제목·매체·주소만 남기고 설명과 본문은 버린다.
 * 주소에 키가 들어가므로 주소와 응답 본문은 로그에 남기지 않는다.
 */
async function fetchGNews(apiKey, pauseMs) {
  const from = new Date(Date.now() - MAX_ARTICLE_AGE_DAYS * 86_400_000).toISOString()
  const out = []
  for (const [i, q] of GNEWS_QUERIES.entries()) {
    if (i > 0) await sleep(pauseMs)
    try {
      const params = new URLSearchParams({ q, lang: 'en', max: '10', in: 'title', sortby: 'publishedAt', from, apikey: apiKey })
      const res = await fetch(`${GNEWS_URL}?${params}`, {
        headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      if (!res.ok) {
        logger.warn(`[permitted] GNews "${q}" failed: HTTP ${res.status}`)
        if ([401, 403, 429].includes(res.status)) break   // 키 문제나 한도 초과면 더 부르지 않는다
        continue
      }
      for (const a of (await res.json()).articles ?? []) {
        if (!a.title || !a.url) continue
        out.push({
          title: a.title, description: '', source_name: a.source?.name || 'Unknown', url: a.url,
          published_at: a.publishedAt, feed: 'GNews', paper: false, priority: 2,
          credit: { by: a.source?.name || 'Unknown', via: 'GNews' },
        })
      }
    } catch (e) {
      logger.warn(`[permitted] GNews "${q}" failed: ${e.name}`)
    }
  }
  return out
}

/** 주제에 맞는지. 논문은 AI 자리에만 쓰고, 긴 글은 제목과 앞부분만 본다. */
export function permittedMatches(article, keyword) {
  if (article.paper && keyword.toLowerCase() !== 'ai') return false
  return articleMatches({ ...article, description: article.description.slice(0, LEAD_CHARS) }, keyword)
}

/** 모든 출처를 읽는다. 한 곳이 실패해도 나머지로 계속한다. */
export async function collectPermitted({ gnewsPauseMs = 1100 } = {}) {
  const tasks = PERMITTED_FEEDS.map(f => [f.name, fetchFeed(f)])
  if (config.news.gnewsApiKey) tasks.push(['GNews', fetchGNews(config.news.gnewsApiKey, gnewsPauseMs)])
  else logger.info('[permitted] GNEWS_API_KEY 없음 — GNews 건너뜀')

  const results = await Promise.allSettled(tasks.map(([, p]) => p))
  const counts = {}, seen = new Set(), articles = []
  results.forEach((r, i) => {
    const name = tasks[i][0]
    if (r.status === 'rejected') {
      counts[name] = null
      logger.warn(`[permitted] ${name} failed: ${r.reason?.message}`)
      return
    }
    counts[name] = r.value.length
    for (const a of r.value) {
      if (seen.has(a.url)) continue
      seen.add(a.url)
      articles.push(a)
    }
  })
  const topics   = SLOTS.flatMap(s => s.candidates)
  const oldest   = Date.now() - MAX_FEED_DAYS * 86_400_000
  const relevant = articles.filter(a =>
    !(Date.parse(a.published_at) < oldest) && topics.some(k => permittedMatches(a, k)))
  // 본문이 있는 기관 글 → 논문 → 제목뿐인 GNews 순. 같은 순위 안에서는 최신순
  relevant.sort((a, b) => a.priority - b.priority || (Date.parse(b.published_at) || 0) - (Date.parse(a.published_at) || 0))
  logger.info(`[permitted] ${relevant.length} relevant of ${articles.length} articles`)
  return { articles: relevant, counts }
}

// 사용자가 여럿이어도 한 프로세스에서 한 번만 읽는다 (GNews 한도와 요청 예절)
let _collected = null

/**
 * 허용 출처만으로 5개 자리를 고른다. 반환 형식은 fetchArticlesFromPool과 같다.
 * curate=false면 LLM을 부르지 않는다(비교용).
 */
export async function fetchPermittedArticles(userId, keywords = [], limit = 5, override = {}, { curate = true } = {}) {
  _collected ??= collectPermitted()
  const { articles, counts } = await _collected
  const usedUrls = await loadUsedUrls(userId)
  const result = await selectArticles({
    rawPool: articles, usedUrls, keywords, limit, override, matches: permittedMatches, curate,
  })
  result.report.sourceCounts = counts
  return result
}
