// test/sources-mode.test.js
// BRIEFING_SOURCES 세 모드를 runner 전체로 확인한다. 외부 요청은 모두 가짜 응답이다.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { REPO, fakeHttp, fakeSmtp, runNode, smtpEnv, tempDir } from './helpers.js'

const USER = 'aaaaaaaa-0000-0000-0000-000000000000'
const FEED = `<rss><item><title>AI rules explained</title><link>https://www.eff.org/new</link><description>&lt;p&gt;New rules.&lt;/p&gt;</description><pubDate>${new Date().toUTCString()}</pubDate></item></rss>`

async function run(t, mode, { feed = FEED } = {}) {
  const smtp = await fakeSmtp(), dir = tempDir()
  let row = null
  const http = await fakeHttp((req, url, body) => {
    if (url.pathname === '/api/chat') return { body: { message: { content: 'Good morning.' } } }
    if (url.pathname.endsWith('/a_user_settings')) {
      return { body: [{
        schedule_enabled: true, schedule_hour_utc: new Date().getUTCHours(), timezone: 'Asia/Seoul',
        llm_provider: 'ollama', llm_model: 'test', news_page_size: 1, news_keywords: ['ai'],
        a_user_profiles: { id: USER, email: 'u@example.com', is_active: true },
      }] }
    }
    if (url.pathname.endsWith('/a_news_pool')) {
      return { body: [{ title: 'AI pool story', description: '', source_name: 's', url: 'https://e.com/old', published_at: null }] }
    }
    if (url.pathname.endsWith('/a_briefing_logs')) {
      if (req.method === 'POST') { row = JSON.parse(body); return { status: 201, body: { id: 1 } } }
      if (req.method === 'HEAD') return { headers: { 'Content-Range': '*/0' } }
      return { body: [] }
    }
  })
  t.after(() => { smtp.close(); http.close() })
  const stub = join(dir, 'stub.mjs')
  writeFileSync(stub, `const real = globalThis.fetch
globalThis.fetch = async (u, o) => {
  const host = new URL(u.url ?? u).hostname
  if (host === '127.0.0.1') return real(u, o)
  console.log('OUTBOUND ' + host)
  return host === 'www.eff.org' ? new Response(${JSON.stringify(feed)}) : new Response('', { status: 503 })
}`)
  const r = await runNode(join(REPO, 'src/pipeline/runner.js'), { env: {
    NODE_OPTIONS: `--import=${pathToFileURL(stub)}`, ...(mode ? { BRIEFING_SOURCES: mode } : {}),
    SUPABASE_URL: http.url, SUPABASE_SERVICE_KEY: 'k', OLLAMA_BASE_URL: http.url, SKIP_AUDIO: 'true', ...smtpEnv(smtp),
  } })
  const reports = join(r.cwd, 'briefings', '_reports')
  return {
    ...r, row, mails: smtp.mails,
    outbound: [...r.out.matchAll(/OUTBOUND (\S+)/g)].map(m => m[1]),
    pool: http.requests.filter(q => q.path.endsWith('/a_news_pool')),
    report: existsSync(reports) ? readdirSync(reports).map(f => readFileSync(join(reports, f), 'utf8')).join('\n') : '',
  }
}

test('기본값: 새 출처를 전혀 읽지 않고 기존 기사로 방송한다', async t => {
  const r = await run(t)
  assert.equal(r.code, 0, r.out)
  assert.deepEqual(r.outbound, [])
  assert.deepEqual(r.row.articles.map(a => a.url), ['https://e.com/old'])
  assert.ok(!('credit' in r.row.articles[0]) && !r.report.includes('새 출처 비교'))
})

test('compare: 방송은 기존 기사 그대로이고 새 출처의 선정은 리포트에만 남는다', async t => {
  const r = await run(t, 'compare')
  assert.equal(r.code, 0, r.out)
  assert.deepEqual(r.row.articles.map(a => a.url), ['https://e.com/old'])
  assert.match(r.report, /새 출처 비교[\s\S]*https:\/\/www\.eff\.org\/new/)
  assert.ok(r.pool.every(q => q.method === 'GET'), '카드뉴스가 읽는 a_news_pool에 쓰지 않는다')
})

test('permitted: 새 출처로만 방송하고 기존 기사 풀을 건드리지 않는다', async t => {
  const r = await run(t, 'permitted')
  assert.equal(r.code, 0, r.out)
  assert.equal(r.row.articles[0].url, 'https://www.eff.org/new')
  assert.equal(r.row.articles[0].credit.license, 'CC BY 4.0')
  assert.equal(r.pool.length, 0)
  assert.ok(!r.outbound.some(h => /google|newsapi/.test(h)))
})

test('permitted: 기사가 하나도 없으면 기존 출처로 돌아가지 않고 알림을 보낸다', async t => {
  const r = await run(t, 'permitted', { feed: '<rss></rss>' })
  assert.equal(r.code, 1, r.out)
  assert.equal(r.row, null)
  assert.equal(r.mails.length, 1)
  assert.ok(!r.outbound.some(h => /google|newsapi/.test(h)))
})

test('공개 API와 팟캐스트 설명에 출처를 싣고 기사 목록은 내보내지 않는다', async t => {
  const http = await fakeHttp((req, url) => url.pathname.endsWith('/a_user_settings')
    ? { body: [{ user_id: USER }] }
    : { body: [
      { id: 1, date: '2026-12-29', script: 'Hi', audio_url: 'https://e.com/a.mp3', created_at: new Date().toISOString(),
        articles: [{ title: 'T & U', description: 'long material', url: 'https://www.eff.org/new', credit: { by: 'EFF', license: 'CC BY 4.0', licenseUrl: 'https://cc.example/4' } }] },
      { id: 2, date: '2026-12-28', script: 'Old', audio_url: 'https://e.com/b.mp3', created_at: new Date().toISOString(),
        articles: [{ title: 'Google story', url: 'https://news.google.com/x' }] },
    ] })
  t.after(() => http.close())
  Object.assign(process.env, { SUPABASE_URL: http.url, SUPABASE_SERVICE_KEY: 'k' })
  const { handleApiRequest } = await import('../src/api/router.js')
  const get = async url => {
    let status, body
    await handleApiRequest({ url, method: 'GET', headers: { host: 'x' } }, { writeHead: s => { status = s }, end: b => { body = b }, setHeader() {} })
    assert.equal(status, 200, body)
    return body
  }
  const history = await get('/api/history')
  const { items } = JSON.parse(history)
  assert.equal(items[0].credits[0].by, 'EFF')
  assert.deepEqual(items[1].credits, [])
  assert.ok(!history.includes('long material') && !history.includes('news.google.com'))
  const feed = await get(`/api/feed/${USER}.xml`)
  assert.match(feed, /Sources<br\/>"?.*T &amp; U.*CC BY 4\.0: https:\/\/cc\.example\/4/)
  assert.equal(feed.match(/Sources<br\/>/g).length, 1)
})
