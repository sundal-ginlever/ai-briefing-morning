// src/collector/publisher-feeds.js
// 매체가 공개한 RSS에서 기사 요약·본문 앞부분을 읽어 대본 자료로 쓴다.
//
// 구글 뉴스 링크는 매체 주소를 알려주지 않고 자동 접근도 막혀 있어(robots.txt) 본문을 얻을 수 없다.
// 그래서 기사 페이지를 긁지 않고, 매체가 배포용으로 내놓은 RSS만 브리핑을 만들 때 한 번씩 읽는다.
// 읽은 글은 메모리에서만 쓰고 DB·파일·로그에는 남기지 않는다(글자 수만 남긴다).

import { logger } from '../utils/logger.js'
import { parseRSSItems, htmlToText } from './sources/rss.js'

// robots.txt가 허용하고 요약이 실린 피드만 (2026-12-29 확인). 리다이렉트는 따라가지 않으므로 최종 주소를 적는다.
export const PUBLISHER_FEEDS = [
  { name: 'TechCrunch',            url: 'https://techcrunch.com/category/artificial-intelligence/feed/' },
  { name: 'The Guardian',          url: 'https://www.theguardian.com/technology/artificialintelligenceai/rss' },
  { name: 'MIT Technology Review', url: 'https://www.technologyreview.com/feed/' },
  { name: 'CoinDesk',              url: 'https://www.coindesk.com/arc/outboundfeeds/rss/' },
  { name: 'Cointelegraph',         url: 'https://cointelegraph.com/rss' },
  { name: 'Decrypt',               url: 'https://decrypt.co/feed' },
  { name: 'CryptoSlate',           url: 'https://cryptoslate.com/feed/' },
  { name: 'BeInCrypto',            url: 'https://beincrypto.com/feed/' },
  { name: 'CryptoPotato',          url: 'https://cryptopotato.com/feed/' },
  { name: 'Bitcoin Magazine',      url: 'https://bitcoinmagazine.com/feed' },
  { name: 'Nasdaq',                url: 'https://www.nasdaq.com/feed/rssoutbound?symbol=PLTR' },
]

const USER_AGENT        = 'news-briefing-reader/1.0'
const TIMEOUT_MS        = 10_000             // 동시에 읽으므로 전체 시간의 상한이기도 하다
const MAX_BYTES         = 3 * 1024 * 1024
export const MIN_EXCERPT_CHARS = 80          // 이보다 짧으면 제목뿐인 기사와 다를 바 없다
export const MAX_EXCERPT_CHARS = 1500

/** 피드 하나를 읽는다. 리다이렉트·XML이 아닌 응답·너무 큰 응답은 거부한다. */
export async function readFeed(url, { timeoutMs = TIMEOUT_MS, maxBytes = MAX_BYTES } = {}) {
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/rss+xml, application/xml, text/xml' },
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  })
  const type = res.headers.get('content-type') || ''
  const problem = !res.ok ? `HTTP ${res.status}` : !/xml|rss/i.test(type) ? `XML 아님(${type || '형식 없음'})` : null
  if (problem) {
    await res.body?.cancel().catch(() => {})
    throw new Error(problem)
  }
  const chunks = []
  let size = 0
  for await (const chunk of res.body) {
    size += chunk.length
    if (size > maxBytes) throw new Error(`응답이 ${maxBytes}바이트를 넘음`)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** 문장이 끝나는 곳에서 자른다. */
function trimToSentence(text) {
  if (text.length <= MAX_EXCERPT_CHARS) return text
  const cut = text.slice(0, MAX_EXCERPT_CHARS)
  const end = Math.max(...['. ', '? ', '! ', '." ', '.” '].map(s => cut.lastIndexOf(s) + s.trim().length))
  return end > MIN_EXCERPT_CHARS ? cut.slice(0, end) : cut
}

/** 피드 항목에서 대본에 넘길 발췌를 고른다. 쓸 만한 글이 없으면 null. */
export function excerptOf(item) {
  const clean = text => text
    .replace(/\s*(?:The post\b.{0,300}\bappeared first on\b.*|Read the full story on\b.*|Continue reading\.*|Read more\.*|\[(?:…|\.\.\.)\]|(?:…|\.\.\.))\s*$/i, '')
    .trim()
  const body    = clean(htmlToText(item.content || ''))
  const summary = clean(item.description || '')
  // 본문이 요약보다 짧으면 이미지 설명 같은 조각이다
  const [text, kind] = body.length > summary.length ? [body, 'rss-body'] : [summary, 'rss-summary']
  if (text.length < MIN_EXCERPT_CHARS || text === item.title) return null
  return { text: trimToSentence(text), kind }
}

/**
 * 모든 피드를 한 번씩 읽는다. 실패한 피드는 건너뛰고 예외를 던지지 않는다.
 * articles는 a_news_pool 행과 같은 모양이고 글은 담지 않는다. 글은 url로 찾는 excerpts에만 있다.
 */
export async function fetchPublisherFeeds(feeds = PUBLISHER_FEEDS, options) {
  const articles = [], excerpts = new Map(), failed = []
  const results = await Promise.allSettled(feeds.map(async f => parseRSSItems(await readFeed(f.url, options))))
  results.forEach((r, i) => {
    const { name } = feeds[i]
    if (r.status === 'rejected') {
      const reason = r.reason?.name === 'TimeoutError' ? '시간 초과' : r.reason?.cause?.message || r.reason?.message
      failed.push(name)
      logger.warn(`[publisher-feeds] ${name} 건너뜀: ${reason}`)
      return
    }
    for (const item of r.value) {
      const published = Date.parse(item.pubDate)
      if (!item.title || !/^https?:\/\//.test(item.link) || Number.isNaN(published) || excerpts.has(item.link)) continue
      const excerpt = excerptOf(item)
      if (!excerpt) continue
      excerpts.set(item.link, excerpt)
      articles.push({
        title: item.title, description: '', source_name: name, url: item.link,
        published_at: new Date(published).toISOString(),
      })
    }
  })
  logger.info(`[publisher-feeds] ${feeds.length - failed.length}/${feeds.length}곳에서 기사 ${articles.length}개`)
  return { articles, excerpts, failed }
}
