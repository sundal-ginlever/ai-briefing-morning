// test/permitted.test.js
import { test } from 'node:test'
import assert from 'node:assert/strict'

for (const k of ['GNEWS_API_KEY', 'BRIEFING_SOURCES']) delete process.env[k]
const { config } = await import('../config/index.js')
const { collectPermitted, permittedMatches, PERMITTED_FEEDS, GNEWS_QUERIES } = await import('../src/collector/permitted.js')
const { selectArticles } = await import('../src/collector/pool-reader.js')
const { buildSelectionReport } = await import('../src/pipeline/selection-report.js')
const { buildCredits, creditText } = await import('../src/utils/credits.js')
const { buildEmailHTML } = await import('../src/providers/email.js')

const now = new Date(Date.now() - 3600_000)
const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const item = (title, link, desc, extra = '') =>
  `<item><title>${title}</title><link>${link}</link><description>${esc(desc)}</description><pubDate>${now.toUTCString()}</pubDate>${extra}</item>`
const FEEDS = {
  'www.eff.org': `<rss>${item('Who Decides on AI &amp; Speech', 'https://www.eff.org/a', '<div><p>AI rules matter.</p><p>' + 'Long sentence here. '.repeat(200) + '</p></div>', '<dc:creator>Jane Doe</dc:creator>')}
    ${item('AI in March', 'https://www.eff.org/old', '<p>AI</p>').replace(now.toUTCString(), 'Sun, 01 Mar 2026 00:00:00 GMT')}
    ${item('AI links | EFFector 1', 'https://www.eff.org/letter', '<p>AI</p>')}
    ${item('Printer dots', 'https://www.eff.org/b', '<p>' + 'x '.repeat(400) + 'AI</p>')}</rss>`,
  'www.gov.uk': `<feed><entry><title>AI committee meets</title><updated>${now.toISOString()}</updated><link rel="alternate" type="text/html" href="https://www.gov.uk/c"/><summary type="html">Ministers met.</summary></entry></feed>`,
  'digital-strategy.ec.europa.eu': `<rss>${item('AI rules apply', 'https://eu.example/d', '<span>Anonymous (not verified)</span><p class="x">The rules now apply.</p>', '<dc:creator>Anonymous</dc:creator>')}</rss>`,
  'bitcoinops.org': `<feed><entry xml:lang="en"><title type="html">Bitcoin Optech Newsletter #1</title><link href="https://bitcoinops.org/n1" rel="alternate"/><published>${now.toISOString()}</published><content type="html" xml:base="x">${esc('<p>This week: bitcoin fees.</p>')}</content></entry>
    <entry><title>Bitcoin Optech Newsletter #1 Recap Podcast</title><link href="https://bitcoinops.org/p1" rel="alternate"/><published>${now.toISOString()}</published><content>x</content></entry></feed>`,
  'rss.arxiv.org': `<rss>${item('AI agents that plan', 'https://arxiv.org/abs/1', 'arXiv:1 Announce Type: new \nAbstract: We study bitcoin agents.')}
    ${item('AI agents, revised', 'https://arxiv.org/abs/2', 'arXiv:2 Announce Type: replace \nAbstract: Old.')}
    ${item('Graph pruning', 'https://arxiv.org/abs/3', 'arXiv:3 Announce Type: new \nAbstract: AI.')}</rss>`,
  'www.federalreserve.gov': '<rss></rss>',
}

/** 외부 요청을 모두 가로챈다. gnews(q) → [status, body] */
async function withFetch(gnews, fn) {
  const real = globalThis.fetch, calls = []
  globalThis.fetch = async (url, opts) => {
    const u = new URL(url)
    calls.push({ url: u, opts })
    if (u.hostname === 'gnews.io') {
      const [status, body] = gnews(u.searchParams.get('q'))
      return new Response(JSON.stringify(body), { status })
    }
    if (!(u.hostname in FEEDS)) return new Response('down', { status: 503 })   // NIST
    return new Response(FEEDS[u.hostname])
  }
  try { return { result: await fn(), calls } } finally { globalThis.fetch = real }
}

const gArticle = (title, n) => ({
  title, description: 'publisher text', content: 'publisher body', url: `https://pub.example/${n}`,
  publishedAt: now.toISOString(), source: { name: 'Example Times' },
})

test('기본값은 기존 출처다', () => {
  assert.equal(config.news.sources, 'current')
  assert.equal(config.news.gnewsApiKey, '')
})

test('키가 없으면 GNews를 부르지 않고, 한 출처가 실패해도 나머지를 모은다', async () => {
  const { result, calls } = await withFetch(() => [200, {}], () => collectPermitted())
  assert.equal(calls.length, PERMITTED_FEEDS.length)
  assert.ok(calls.every(c => c.url.hostname !== 'gnews.io' && c.opts.headers['User-Agent'] === 'news-briefing-reader/1.0'))
  assert.equal(result.counts.NIST, null)
  assert.ok(!('GNews' in result.counts))

  const byUrl = Object.fromEntries(result.articles.map(a => [a.url, a]))
  assert.deepEqual(Object.keys(byUrl).sort(), [
    'https://arxiv.org/abs/1', 'https://bitcoinops.org/n1', 'https://eu.example/d', 'https://www.eff.org/a', 'https://www.gov.uk/c',
  ])
  const eff = byUrl['https://www.eff.org/a']
  assert.equal(eff.title, 'Who Decides on AI & Speech')
  assert.ok(eff.description.startsWith('AI rules matter.') && eff.description.length <= 1200 && eff.description.endsWith('.'))
  assert.equal(eff.credit.author, 'Jane Doe')
  assert.equal(byUrl['https://eu.example/d'].description, 'The rules now apply.')
  assert.equal(byUrl['https://eu.example/d'].credit.author, undefined)
  assert.equal(byUrl['https://arxiv.org/abs/1'].description, 'We study bitcoin agents.')
})

test('GNews는 제목만 남기고 실행당 6회만 부른다', async t => {
  config.news.gnewsApiKey = 'k-secret'
  t.after(() => { config.news.gnewsApiKey = '' })
  const { result, calls } = await withFetch(
    q => [200, { articles: q === 'palantir' ? [gArticle('Palantir wins contract', 1)] : [] }],
    () => collectPermitted({ gnewsPauseMs: 0 }))
  const g = calls.filter(c => c.url.hostname === 'gnews.io')
  assert.equal(g.length, 6)
  assert.equal(GNEWS_QUERIES.length, 6)
  assert.ok((12 + 1) * GNEWS_QUERIES.length <= 100, '예약 12회 + 재실행 1회가 하루 한도 안')
  const a = result.articles.find(x => x.feed === 'GNews')
  assert.equal(a.description, '')
  assert.ok(!JSON.stringify(a).includes('publisher'))
  assert.equal(result.articles.at(-1), a, '제목뿐인 기사는 본문이 있는 기사 뒤')
})

test('GNews 한도 초과면 바로 멈추고 키를 로그에 남기지 않는다', async t => {
  config.news.gnewsApiKey = 'k-secret'
  const logs = [], real = { log: console.log, warn: console.warn, error: console.error }
  for (const k of Object.keys(real)) console[k] = (...a) => logs.push(a.join(' '))
  t.after(() => { config.news.gnewsApiKey = ''; Object.assign(console, real) })
  const { result, calls } = await withFetch(() => [403, { errors: ['quota k-secret'] }], () => collectPermitted({ gnewsPauseMs: 0 }))
  Object.assign(console, real)
  assert.equal(calls.filter(c => c.url.hostname === 'gnews.io').length, 1)
  assert.equal(result.counts.GNews, 0)
  assert.ok(result.articles.length > 0)
  assert.ok(logs.some(l => l.includes('403')) && !logs.join('\n').includes('k-secret'))
})

test('선정: 논문은 AI 자리에만, 출처 정보가 기사에 남고, LLM 없이 비교한다', async () => {
  const { result: { articles, counts } } = await withFetch(() => [200, {}], () => collectPermitted())
  const paper = articles.find(a => a.paper)
  assert.ok(permittedMatches(paper, 'AI') && !permittedMatches(paper, 'bitcoin'))

  const { articles: picked, report } = await selectArticles({
    rawPool: articles, usedUrls: new Set(['https://www.eff.org/a']), limit: 5, matches: permittedMatches, curate: false,
  })
  assert.ok(!picked.some(a => a.url === 'https://www.eff.org/a'), '최근 쓴 기사 제외')
  assert.ok(picked.every(a => a.credit?.by))
  assert.equal(report.selected.find(s => s.selectedBy === 'slot:crypto').url, 'https://bitcoinops.org/n1')

  report.sourceCounts = counts
  const md = buildSelectionReport({ report: { selected: [], comparison: report }, date: '2026-12-29' })
  assert.match(md, /새 출처 비교 \(방송에는 쓰지 않음\)/)
  assert.match(md, /NIST 실패/)
  assert.match(md, /GNEWS_API_KEY가 없어/)
  assert.ok(!buildSelectionReport({ report: { selected: [] }, date: 'x' }).includes('새 출처 비교'))
})

test('출처 표시: 새 출처 기사에만 나오고, 라이선스 링크와 이스케이프를 지킨다', () => {
  assert.deepEqual(buildCredits([{ title: 'old', url: 'https://news.google.com/x' }]), [])
  assert.deepEqual(buildCredits(null), [])
  const credits = buildCredits([
    { title: 'A <b>', url: 'https://e.org/a', credit: { by: 'EFF', author: 'Jane', license: 'CC BY 4.0', licenseUrl: 'https://cc.example/4' } },
    { title: 'P', url: 'https://p.org', credit: { by: 'Example Times', via: 'GNews' } },
    { title: 'bad', url: 'javascript:alert(1)', credit: { by: 'x' } },
  ])
  assert.equal(credits.length, 2)
  assert.equal(creditText(credits[0]), '"A <b>" — Jane, EFF. https://e.org/a [CC BY 4.0: https://cc.example/4]')
  assert.equal(credits[1].by, 'Example Times (via GNews)')

  const base = { audioUrl: null, script: 's', headlines: ['h'], date: 'd' }
  const html = buildEmailHTML({ ...base, credits })
  assert.ok(html.includes('A &lt;b&gt;') && html.includes('https://cc.example/4') && html.includes('rewritten by AI'))
  assert.ok(!buildEmailHTML(base).includes('Sources'))
})
