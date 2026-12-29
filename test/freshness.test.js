import test from 'node:test'
import assert from 'node:assert/strict'
import { fakeHttp } from './helpers.js'
import { buildSelectionReport } from '../src/pipeline/selection-report.js'

const DAY = 24 * 60 * 60 * 1000
const ago = days => new Date(Date.now() - days * DAY).toISOString()
const art = (id, title, published_at) =>
  ({ title, description: '', source_name: 's', url: `https://e.com/${id}`, published_at })

// config는 처음 import할 때 환경변수를 읽으므로 서버 하나를 띄우고 풀만 바꿔 쓴다
let pool = []
const sb = await fakeHttp((req, url) => {
  if (url.pathname.endsWith('/a_briefing_logs')) return { body: [] }
  // 실제 DB처럼 published_at 내림차순, null은 맨 앞(Postgres DESC 기본값)
  if (url.pathname.endsWith('/a_news_pool')) {
    return { body: [...pool].sort((a, b) =>
      (b.published_at ? Date.parse(b.published_at) : Infinity) - (a.published_at ? Date.parse(a.published_at) : Infinity) || 0) }
  }
})
test.after(() => sb.close())
process.env.SUPABASE_URL = sb.url
process.env.SUPABASE_SERVICE_KEY = 'test-key'
process.env.PUBLISHER_FEEDS = 'off'
const { fetchArticlesFromPool, splitByFreshness, MAX_ARTICLE_AGE_DAYS } = await import('../src/collector/pool-reader.js')

const KEYWORDS = ['AI', 'bitcoin', 'palantir', 'erebor', 'DeFi', 'TVL']
const select = async (articles, limit = 5) => {
  pool = articles
  const { articles: picked, report } = await fetchArticlesFromPool('u1', KEYWORDS, limit)
  return { ids: picked.map(a => a.url.split('/').pop()), report,
    md: buildSelectionReport({ report, articles: picked, userId: 'u1', date: '2026-12-28' }) }
}

const FOUR_SLOTS = [
  art('ai', 'AI chips', ago(0.1)), art('btc', 'bitcoin falls', ago(0.2)),
  art('pltr', 'palantir rises', ago(0.3)), art('erebor', 'erebor lends', ago(0.4)),
]
const STARKNET = art('starknet', 'Starknet (STRK) Drops 7% Amid DeFi TVL Collapse', ago(64))

test('64일 지난 Starknet 기사 대신 최신 DeFi 기사를 고르고 키워드 분포에서도 뺀다', async () => {
  const { ids, report, md } = await select([...FOUR_SLOTS, STARKNET, art('defi', 'DeFi lending TVL grows', ago(2))])
  assert.ok(ids.includes('defi') && !ids.includes('starknet'), ids.join())
  assert.equal(ids.length, 5)
  assert.deepEqual([report.keywordDistribution.TVL, report.keywordDistribution.DeFi], [1, 1])
  assert.deepEqual([report.staleExcluded, report.staleFilled], [1, 0])
  assert.match(md, /발행 3일 초과로 제외: 1개/)
})

test('AI 폴백 후보에도 오래된 기사는 들어가지 않는다', async () => {
  const { ids, report } = await select([...FOUR_SLOTS, STARKNET, art('other', 'Markets rally', ago(1))])
  assert.ok(ids.includes('other') && !ids.includes('starknet'), ids.join())
  assert.equal(report.stage2CandidateCount, 1)
})

test('딱 3일까지는 최신, 1ms라도 넘으면 오래된 기사다', () => {
  const now = Date.parse('2026-12-28T00:00:00Z')
  const edge = now - MAX_ARTICLE_AGE_DAYS * DAY
  const r = splitByFreshness([
    art('in', 'x', new Date(edge).toISOString()), art('out', 'x', new Date(edge - 1).toISOString()),
  ], now)
  assert.deepEqual([r.fresh.length, r.stale.length, r.stale[0].url], [1, 1, 'https://e.com/out'])
})

test('발행일이 없거나 이상하거나 미래면 undated로 나눈다', () => {
  const now = Date.parse('2026-12-28T00:00:00Z')
  const r = splitByFreshness([
    art('null', 'x', null), art('undef', 'x', undefined), art('bad', 'x', 'not a date'), art('future', 'x', '2027-06-01T00:00:00Z'),
  ], now)
  assert.deepEqual([r.fresh.length, r.undated.length, r.stale.length], [0, 4, 0])
})

test('발행일을 모르는 기사는 최신 기사 뒤로 밀리지만 자리가 비면 쓰이고 리포트에 남는다', async () => {
  const undatedAi = art('undated-ai', 'AI undated', null)
  const futureDefi = art('future-defi', 'DeFi TVL outlook', ago(-30))
  const { ids, report, md } = await select([...FOUR_SLOTS, undatedAi, futureDefi])
  assert.deepEqual([ids[0], ids.includes('future-defi'), ids.includes('undated-ai')], ['ai', true, false])
  assert.equal(report.undatedCount, 2)
  assert.match(md, /발행일 확인 불가\(없음·오류·미래\): 2개/)
  assert.match(md, /슬롯\[defi\].*발행일 확인 불가/)
})

test('최신 기사가 모자라면 오래된 기사를 최신순으로 채우고 표시한다', async () => {
  const { ids, report, md } = await select([
    art('ai', 'AI chips', ago(0.1)), art('other', 'Markets rally', ago(1)),
    STARKNET, art('old10', 'Ten days old', ago(10)), art('old5', 'AI five days old', ago(5)), art('old90', 'Ninety', ago(90)),
  ])
  assert.deepEqual(ids, ['ai', 'other', 'old5', 'old10', 'starknet'])
  assert.deepEqual([report.staleFilled, report.staleExcluded], [3, 1])
  assert.equal(report.keywordDistribution.AI, 1)
  assert.match(md, /3단계 — 오래된 기사로 채움\*\*: 3개/)
  assert.match(md, new RegExp(`⏳ 오래된 기사로 채움 \\(발행 ${ago(64).slice(0, 10)}\\)`))
  assert.match(md, /키워드 기반 선정 비율: \*\*20%\*\* \(1\/5\)/)
})

test('최신 기사가 하나도 없어도 브리핑은 비지 않는다', async () => {
  const { ids, md } = await select([STARKNET, art('old5', 'Five', ago(5))])
  assert.deepEqual(ids, ['old5', 'starknet'])
  assert.match(md, /부족분 폴백\*\*: 0개 \(최신 후보 없음\)/)
})
