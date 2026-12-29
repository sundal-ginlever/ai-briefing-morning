import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { REPO, fakeHttp, fakeSmtp, runNode, smtpEnv } from './helpers.js'

const RUNNER = join(REPO, 'src/pipeline/runner.js')
const A = 'aaaaaaaa-0000-0000-0000-000000000000'
const B = 'bbbbbbbb-0000-0000-0000-000000000000'

const user = id => ({
  schedule_enabled: true, schedule_hour_utc: new Date().getUTCHours(), timezone: 'Asia/Seoul',
  llm_provider: 'ollama', llm_model: 'test', news_page_size: 1, news_keywords: ['ai'],
  a_user_profiles: { id, email: 'u@example.com', is_active: true },
})

async function run(t, { users = [user(A)], insert = () => ({ status: 201, body: { id: 1 } }), settings, check, script = 'Good morning.' }) {
  const smtp = await fakeSmtp()
  const http = await fakeHttp((req, url, body) => {
    if (url.pathname === '/api/chat') return { body: { message: { content: script } } }
    if (url.pathname.endsWith('/a_user_settings')) return settings ?? { body: users }
    if (url.pathname.endsWith('/a_news_pool')) {
      return { body: [{ title: 'AI news', description: 'd', source_name: 's', url: 'https://e.com/1', published_at: null }] }
    }
    if (url.pathname.endsWith('/a_briefing_logs')) {
      if (req.method === 'POST') return insert(JSON.parse(body))
      if (req.method === 'HEAD') return check?.(url) ?? { headers: { 'Content-Range': '*/0' } }
      return { body: [] }
    }
  })
  t.after(() => { smtp.close(); http.close() })
  const r = await runNode(RUNNER, { env: {
    SUPABASE_URL: http.url, SUPABASE_SERVICE_KEY: 'k', OLLAMA_BASE_URL: http.url, SKIP_AUDIO: 'true', ...smtpEnv(smtp),
  } })
  const dir = join(r.cwd, 'briefings')
  const reports = join(dir, '_reports')
  const report = existsSync(reports) ? readdirSync(reports).map(f => readFileSync(join(reports, f), 'utf8')).join('\n') : ''
  return { ...r, report, mails: smtp.mails, md: existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith('.md')) : [] }
}

test('저장에 성공하면 MD를 쓰고 0으로 끝난다', async t => {
  const r = await run(t, {})
  assert.equal(r.code, 0, r.out)
  assert.equal(r.md.length, 1)
  assert.equal(r.mails.length, 0)
})

test('자료에 없는 숫자가 있어도 브리핑은 나가고 로그와 리포트에 남는다', async t => {
  const r = await run(t, { script: 'AI news grew thirty percent.' })
  assert.equal(r.code, 0, r.out)
  assert.equal(r.md.length, 1)
  assert.equal(r.mails.length, 0)
  assert.match(r.out, /기사 자료에 없는 숫자: thirty/)
  assert.match(r.report, /자료에 없는 것: thirty/)
})

test('DB 저장이 실패하면 MD 없이 알림을 보내고 1로 끝난다', async t => {
  const r = await run(t, { insert: () => ({ status: 400, body: { code: '42501', message: 'denied' } }) })
  assert.equal(r.code, 1, r.out)
  assert.deepEqual(r.md, [])
  assert.equal(r.mails.length, 1)
})

test('같은 날 행이 이미 있으면 MD도 알림도 없이 0으로 끝난다', async t => {
  const r = await run(t, { insert: () => ({ status: 409, body: { code: '23505', message: 'duplicate key' } }) })
  assert.equal(r.code, 0, r.out)
  assert.deepEqual(r.md, [])
  assert.equal(r.mails.length, 0)
})

test('한 사용자의 저장이 실패해도 다른 사용자는 완료된다', async t => {
  const r = await run(t, {
    users: [user(A), user(B)],
    insert: row => row.user_id === A
      ? { status: 400, body: { code: 'XX000', message: 'boom' } }
      : { status: 201, body: { id: 2 } },
  })
  assert.equal(r.code, 1, r.out)
  assert.equal(r.md.length, 1)
  assert.match(r.md[0], /^bbbbbbbb-/)
  assert.equal(r.mails.length, 1)
})

test('한 사용자의 중복 확인이 실패해도 다른 사용자는 완료된다', async t => {
  const r = await run(t, {
    users: [user(A), user(B)],
    check: url => url.search.includes(A) ? { status: 400 } : undefined,
  })
  assert.equal(r.code, 1, r.out)
  assert.equal(r.md.length, 1)
  assert.equal(r.mails.length, 1)
})

test('사용자 목록 조회가 실패하면 알림을 보내고 1로 끝난다', async t => {
  const r = await run(t, { settings: { status: 400, body: { message: 'db down' } } })
  assert.equal(r.code, 1, r.out)
  assert.equal(r.mails.length, 1)
})
