import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  wordBoundaryMatch, keywordMatches, articleMatches, matchedKeywords, keywordSearchQuery,
} from '../src/collector/keywords.js'
import { collectFromGoogleNewsKeywords } from '../src/collector/sources/rss.js'
import { fakeHttp } from './helpers.js'

// ── 실제 오매칭 사례 (TVL = Trans Valley League 고교 스포츠·공항 코드 등) ──────────
const SPORTS_TVL = [
  'Ripon trio takes TVL ‘Most Outstanding’ awards - Manteca Bulletin',                    // 2026-12-24 브리핑
  'Orestimba boys’ soccer handed shutout loss in TVL home opener - Westside Connect',      // 2026-12-25 브리핑
  'ALL-TVL FOOTBALL: Hilmar floods honors, Hughson’s Beers named MVP - Turlock Journal',
  '5 Wildcats named to All-TVL flag football team - The Union Democrat',
  'South Lake Tahoe (TVL) (KTVL) arrivals, departures, routes and reviews - Flightradar24',
  'High School Roundup: Panthers, Patriots, Wolverines open with TVL wins - thedailystar.com',
  'Hilmar flag football clinches first TVL title, top postseason seed after blanking Orestimba - Turlock Journal',
  'Industrial action ballot a possibility if Capita TVL “refuses to budge” over poor pay offer - The Communication Workers Union',
  'News Taiwanese forwarder TVL to re-enter liner shipping with intra-Asia string - The Loadstar',
]

// ── 정상 DeFi TVL 기사 (계속 매칭돼야 함) ────────────────────────────────────────
const DEFI_TVL = [
  'Ethereum DeFi TVL hits $60 billion as staking inflows return',
  'Ondo Stocks surpasses $1B TVL',
  'Aave TVL still down 43% since KelpDAO hack - Protos',
  'Key facts: Lido\'s 0x02 validators back half of TVL; about 2,038 ETH in rescue costs proposed - TradingView',
  'USAT’s DeFi TVL jumps more than tenfold to $28 million in 30 days - Crypto Briefing',
  'SynFutures exploit drains $610K in USDC, equal to 28% of its TVL - Cryptonews.net',
  'Robinhood Chain TVL surges 45% in August as tokenized RWAs lose ground - The Block',
  'Solana (SOL) and Base Locked at $4B Each in No. 2 DeFi TVL Race - Cryptonews.net',
  'Sky TVL Falls 45% in a Week as USDC Reserve Shrinks - The Defiant',
  'Bedrock uniBTC’s Reported TVL Halves on DefiLlama | The Defiant',
  'Meteora | Pool TVL Analytics | Blockworks Intel - Blockworks',
  'Monad tops $350 million TVL milestone as low fees, falling FDV signal caution - The Block',
]

test('TVL은 DeFi 문맥이 있을 때만 매칭된다 — 고교 스포츠·공항 코드 기사는 차단', () => {
  for (const title of SPORTS_TVL) {
    assert.equal(keywordMatches(title, 'TVL'), false, title)
    assert.doesNotMatch(matchedKeywords({ title }, ['DeFi', 'TVL']).join(','), /\bTVL\b/, title)
  }
})

test('정상 DeFi TVL 기사는 계속 매칭된다', () => {
  for (const title of DEFI_TVL) {
    assert.equal(keywordMatches(title, 'TVL'), true, title)
    assert.ok(matchedKeywords({ title }, ['DeFi', 'TVL']).includes('TVL'), title)
  }
})

test('스포츠 기사에 흔한 단어는 DeFi 문맥으로 보지 않는다', () => {
  for (const title of [
    'Hilmar erases halftime deficit to win TVL opener',
    'Ripon defense yielded just six points in TVL play',
    'Bench provides spark in TVL win',
    'Walk-off blast lifts Orestimba to TVL title',
    'Sol Garcia scores 20 in TVL basketball',
    'TVL standings, Apr 12',
    'Hilmar near TVL title after road win',
  ]) assert.equal(keywordMatches(title, 'TVL'), false, title)
})

test('TVL에 붙은 달러 금액은 DeFi 문맥으로 인정한다 (NEAR 등 일반 단어와 겹치는 체인)', () => {
  assert.equal(keywordMatches('NEAR TVL Drops to $191M Amid 10% Price Decline - KuCoin', 'TVL'), true)
  assert.equal(keywordMatches('XYZ reaches $1.3 billion in TVL', 'TVL'), true)
})

test('문맥 단어는 설명(description)에 있어도 인정한다', () => {
  const article = {
    title: 'XYZ TVL falls sharply',
    description: 'The decentralized lending platform lost deposits this week.',
  }
  assert.equal(keywordMatches(article.title, 'TVL'), false)
  assert.ok(matchedKeywords(article, ['TVL']).includes('TVL'))
})

test('TVL이 아닌 키워드 매칭은 그대로다 (단어 경계)', () => {
  assert.equal(keywordMatches('Trump signs law restricting China AI chips - Reuters', 'AI'), true)
  assert.equal(keywordMatches('Anduril starts work on Arsenal-2 in Baltimore County - WYPR', 'Anduril'), true)
  assert.equal(keywordMatches('DeFi 2027 Outlook: TVL Halved - TechFlow', 'DeFi'), true)
  assert.equal(wordBoundaryMatch('brain Cain again', 'AI'), false)
  assert.equal(keywordMatches('TVL home opener', 'TVL'), false) // 문맥 없음 → 차단
})

// ── 매체 이름 오매칭 ("DeFi Rate"의 미식축구 기사) ──────────────────────────────
const gnews = (headline, publisher, rest = '') => ({
  title: `${headline} - ${publisher}`, description: `${headline} ${publisher}${rest}`, source_name: 'Google News: DeFi',
})

test('매체 이름만 키워드인 구글 뉴스 기사는 매칭하지 않는다', () => {
  const football = 'Jaguars vs. Cowboys Sunday Night Football Predictions, Picks, and Odds'
  assert.equal(articleMatches(gnews(football, 'DeFi Rate'), 'DeFi'), false)
  assert.equal(articleMatches({ ...gnews(football, 'DeFi Rate'), description: '' }, 'DeFi'), false)
  assert.equal(articleMatches(gnews('DeFi lending grows', 'DeFi Rate'), 'DeFi'), true)
  // 설명에서 매체 이름 뒤에 이어지는 다른 기사 제목은 그대로 본다
  assert.equal(articleMatches(gnews(football, 'DeFi Rate', ' DeFi hack drains $5M Reuters'), 'DeFi'), true)
})

test('제목이나 매체 이름에 하이픈이 있어도 매체 이름만 뺀다', () => {
  assert.equal(articleMatches(gnews('Bitcoin slumps - and AI stocks rally', 'CNBC'), 'AI'), true)
  assert.equal(articleMatches(gnews('Congo outbreak grows', 'ABC News - AI, Latest News and Videos'), 'AI'), false)
  assert.equal(articleMatches(gnews('GPU-AI chip-maker wins', 'WBAL-TV'), 'AI'), true)
  assert.equal(articleMatches({ title: 'AI-first phones', description: '', source_name: 'Google News: AI' }, 'AI'), true)
  // 구글 뉴스가 아니면 " - " 뒤도 제목으로 본다
  assert.equal(articleMatches({ title: 'New chips - built for AI', description: '', source_name: 'Hacker News' }, 'AI'), true)
})

test('매체 이름은 TVL의 문맥으로는 계속 쓰인다', () => {
  assert.equal(articleMatches(gnews('Sky TVL Falls 45% in a Week', 'The Defiant'), 'TVL'), true)
  assert.equal(articleMatches(gnews('Sky TVL Falls 45% in a Week', 'Turlock Journal'), 'TVL'), false)
})

test('과거 defi 슬롯의 TVL 선택 69건(~2026-12-25): 51건 통과, 18건 차단', () => {
  const { passed, blocked } = JSON.parse(readFileSync(new URL('./fixtures/tvl-picks.json', import.meta.url)))
  assert.deepEqual([passed.length, blocked.length], [51, 18])
  const match = title => articleMatches({ title, description: '', source_name: 'Google News: TVL' }, 'TVL')
  assert.deepEqual(passed.filter(t => !match(t)), [])
  assert.deepEqual(blocked.filter(match), [])
})

test('Google News 검색어는 TVL만 문맥으로 좁힌다', () => {
  assert.equal(keywordSearchQuery('TVL'), 'TVL (DeFi OR crypto OR blockchain OR "total value locked")')
  assert.equal(keywordSearchQuery(' tvl '), 'TVL (DeFi OR crypto OR blockchain OR "total value locked")')
  assert.equal(keywordSearchQuery('AI'), 'AI')
  assert.equal(keywordSearchQuery('Anduril'), 'Anduril')
})

test('키워드 수집기는 TVL을 문맥 검색어로 요청하고 AI는 그대로 요청한다', async t => {
  const requested = []
  t.mock.method(globalThis, 'fetch', async url => {
    requested.push(String(url))
    return new Response('<rss></rss>')
  })
  await collectFromGoogleNewsKeywords(['TVL', 'AI'])
  assert.equal(requested.length, 2)
  assert.equal(new URL(requested[0]).searchParams.get('q'), keywordSearchQuery('TVL'))
  assert.equal(new URL(requested[1]).searchParams.get('q'), 'AI')
})

test('풀 선정: 최신 고교 스포츠 TVL 기사가 있어도 defi 슬롯은 DeFi TVL 기사를 고른다', async t => {
  // 기사 발행일이 고정돼 있어 신선도 기준(3일)에 걸리지 않게 시계도 그날로 맞춘다
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-24T22:00:00Z') })
  const pool = [
    { title: 'Orestimba boys’ soccer handed shutout loss in TVL home opener - Westside Connect', description: '', source_name: 'Google News: TVL', url: 'https://e.com/sports-1', published_at: '2026-12-24T21:42:24.000Z' },
    { title: 'Ripon trio takes TVL ‘Most Outstanding’ awards - Manteca Bulletin', description: '', source_name: 'Google News: TVL', url: 'https://e.com/sports-2', published_at: '2026-12-23T08:39:47.000Z' },
    { title: 'Trump says he will sign law restricting China\'s access to US AI chips - Reuters', description: '', source_name: 'Google News: AI', url: 'https://e.com/ai', published_at: '2026-12-24T18:00:00.000Z' },
    { title: 'Bitcoin on track to end year significantly lower - CNBC', description: '', source_name: 'Google News: bitcoin', url: 'https://e.com/btc', published_at: '2026-12-24T17:00:00.000Z' },
    { title: 'USAT’s DeFi TVL jumps more than tenfold to $28 million in 30 days - Crypto Briefing', description: '', source_name: 'Google News: DeFi', url: 'https://e.com/defi-tvl', published_at: '2026-12-24T16:00:00.000Z' },
    { title: 'Stanley Druckenmiller Dumped Palantir Stock ... - Yahoo Finance', description: '', source_name: 'Google News: palantir', url: 'https://e.com/pltr', published_at: '2026-12-24T15:00:00.000Z' },
    { title: 'Foundry Robotics Secures $40MM from Erebor Bank - ABF Journal', description: '', source_name: 'Google News: erebor', url: 'https://e.com/erebor', published_at: '2026-12-24T14:00:00.000Z' },
    { title: 'Anduril starts work on Arsenal-2 in Baltimore County - WYPR', description: '', source_name: 'Google News: Anduril', url: 'https://e.com/anduril', published_at: '2026-12-24T13:00:00.000Z' },
  ]
  const sb = await fakeHttp((req, url) => {
    if (url.pathname.endsWith('/a_briefing_logs')) return { body: [] }
    if (url.pathname.endsWith('/a_news_pool')) return { body: pool }
    return { status: 404, body: { message: 'not stubbed' } }
  })
  t.after(() => sb.close())

  process.env.SUPABASE_URL = sb.url
  process.env.SUPABASE_SERVICE_KEY = 'test-key'
  process.env.PUBLISHER_FEEDS = 'off'
  const { fetchArticlesFromPool } = await import('../src/collector/pool-reader.js')

  const keywords = ['AI', 'bitcoin', 'ethereum', 'palantir', 'Anduril', 'erebor', 'semiconductor', 'Bitmine', 'DeFi', 'TVL']
  const { articles, report } = await fetchArticlesFromPool('u1', keywords, 5)

  const urls = articles.map(a => a.url)
  assert.ok(!urls.includes('https://e.com/sports-1'), '스포츠 TVL 기사가 선정되면 안 된다')
  assert.ok(!urls.includes('https://e.com/sports-2'), '스포츠 TVL 기사가 선정되면 안 된다')
  assert.ok(urls.includes('https://e.com/defi-tvl'), 'DeFi TVL 기사가 defi 슬롯에 선정돼야 한다')
  assert.equal(articles.length, 5)

  // 분포 집계도 문맥 규칙을 따른다: 스포츠 TVL 2건 + DeFi TVL 1건 중 TVL 매칭은 1건
  assert.equal(report.keywordDistribution.TVL, 1)
  assert.equal(report.keywordDistribution.DeFi, 1)
  const defi = report.selected.find(s => s.selectedBy === 'slot:defi')
  assert.ok(defi.matched.includes('TVL'))
})
