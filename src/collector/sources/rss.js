// src/collector/sources/rss.js
import { logger } from '../../utils/logger.js'
import { keywordSearchQuery } from '../keywords.js'

const DEFAULT_FEEDS = [
  {
    name: 'Google News - Top',
    url: 'https://news.google.com/rss?hl=en-US&gl=US&ceid=US:en',
    type: 'google-news',
    categories: ['general'],
  },
  {
    name: 'Google News - Technology',
    url: 'https://news.google.com/rss/topics/CAAqJggKIiBDQkFTRWdvSUwyMHZNRGRqTVhZU0FtVnVHZ0pWVXlnQVAB?hl=en-US&gl=US&ceid=US:en',
    type: 'google-news',
    categories: ['technology'],
  },
  {
    name: 'Hacker News',
    url: 'https://hnrss.org/frontpage?count=10',
    type: 'hackernews',
    categories: ['technology'],
  },
]

const GOOGLE_NEWS_SEARCH = 'https://news.google.com/rss/search'

/**
 * Google News RSS 키워드 검색. 키워드별로 따로 검색해 고르게 수집.
 * RSS라 무료·무제한(NewsAPI 쿼터와 무관) → 매 수집마다 호출 가능.
 * 오매칭되는 약어(TVL 등)는 keywords.js 규칙의 문맥 검색어로 좁혀 검색한다.
 */
export async function collectFromGoogleNewsKeywords(keywords, perKeyword = 10) {
  if (!keywords || keywords.length === 0) return []

  const all = []
  for (const kw of keywords) {
    const url = `${GOOGLE_NEWS_SEARCH}?q=${encodeURIComponent(keywordSearchQuery(kw))}&hl=en-US&gl=US&ceid=US:en`
    try {
      logger.info(`[collector:gnews] Searching keyword="${kw}"`)
      const res = await fetch(url)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const xml = await res.text()
      const items = parseRSSItems(xml).slice(0, perKeyword)
      for (const item of items) {
        all.push({
          title:        item.title,
          description:  item.description,
          source_name:  `Google News: ${kw}`,
          source_type:  'google-news-search',
          url:          item.link,
          published_at: toIsoDate(item.pubDate),
          categories:   [],
          keywords:     [kw],
          language:     'en',
        })
      }
      logger.info(`[collector:gnews]   keyword="${kw}": ${items.length} items`)
    } catch (e) {
      logger.warn(`[collector:gnews] keyword="${kw}" failed: ${e.message}`)
    }
  }
  return all
}

export async function collectFromRSS(feeds = DEFAULT_FEEDS) {
  const allArticles = []
  
  for (const feed of feeds) {
    try {
      logger.info(`[collector:rss] Fetching feed="${feed.name}"`)
      const res = await fetch(feed.url)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const xml = await res.text()
      
      const items = parseRSSItems(xml)
      logger.info(`[collector:rss]   ${items.length} items found`)
      
      const normalized = items.map(item => ({
        title:        item.title,
        description:  item.description,
        source_name:  feed.name,
        source_type:  feed.type,
        url:          item.link,
        published_at: toIsoDate(item.pubDate),
        categories:   feed.categories || [],
        language:     'en'
      }))
      allArticles.push(...normalized)
    } catch (err) {
      logger.warn(`[collector:rss] Failed to fetch feed="${feed.name}": ${err.message}`)
    }
  }
  
  return allArticles
}

/** pubDate → ISO. 날짜가 이상한 기사 하나가 피드 전체를 버리지 않도록 수집 시각으로 대신한다. */
function toIsoDate(pubDate) {
  const d = new Date(pubDate || Date.now())
  return (Number.isNaN(d.getTime()) ? new Date() : d).toISOString()
}

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

/** XML/HTML 엔티티를 한 단계만 푼다. 모르는 엔티티는 그대로 둔다. */
function decodeEntities(text) {
  return text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));/gi, (whole, hex, dec, name) => {
    if (name) return Object.hasOwn(NAMED_ENTITIES, name.toLowerCase()) ? NAMED_ENTITIES[name.toLowerCase()] : whole
    const code = hex ? parseInt(hex, 16) : parseInt(dec, 10)
    return code > 0 && code <= 0x10FFFF ? String.fromCodePoint(code) : whole
  })
}

/**
 * RSS description은 대개 HTML 조각이다(구글 뉴스는 긴 링크 태그가 대부분).
 * 태그와 URL이 LLM 프롬프트와 키워드 매칭에 섞이지 않게 글자만 남긴다.
 */
export function htmlToText(html) {
  return decodeEntities(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim()
}

export function parseRSSItems(xml) {
  const items = []
  const itemRegex = /<item>([\s\S]*?)<\/item>/g
  let match
  while ((match = itemRegex.exec(xml)) !== null) {
    const block = match[1]
    items.push({
      title:       extractTag(block, 'title'),
      link:        extractTag(block, 'link'),
      description: htmlToText(extractTag(block, 'description')),
      pubDate:     extractTag(block, 'pubDate'),
    })
  }
  return items
}

/** RSS와 Atom을 함께 읽는다. 설명은 HTML 그대로 돌려준다 (허용 출처용, permitted.js). */
export function parseFeedItems(xml) {
  return [...xml.matchAll(/<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/g)].map(([, kind, block]) => {
    const atom = kind === 'entry'
    const tag  = name => extractTag(block.replace(new RegExp(`<${name}\\s[^>]*>`, 'g'), `<${name}>`), name)
    const link = atom
      ? decodeEntities((block.match(/<link\b(?=[^>]*rel="alternate")[^>]*href="([^"]*)"/) ?? block.match(/<link\b[^>]*href="([^"]*)"/))?.[1] ?? '')
      : tag('link')
    return {
      title:       htmlToText(tag('title')),
      link,
      description: atom ? tag('content') || tag('summary') : tag('description'),
      pubDate:     atom ? tag('published') || tag('updated') : tag('pubDate'),
      author:      atom ? '' : htmlToText(tag('dc:creator')),
    }
  })
}

function extractTag(block, tag) {
  // CDATA와 일반 태그 모두 대응
  const m = block.match(new RegExp(`<${tag}>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([\\s\\S]*?))<\\/${tag}>`))
  if (!m) return ''
  // CDATA 안은 이미 원문이므로 일반 태그 값만 푼다
  return (m[1] ?? decodeEntities(m[2] ?? '')).trim()
}
