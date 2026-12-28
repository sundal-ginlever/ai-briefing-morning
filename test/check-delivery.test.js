import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { REPO, fakeHttp, fakeSmtp, runNode, smtpEnv, tempDir } from './helpers.js'
import { checkDelivery, isTooEarly } from '../src/pipeline/check-delivery.js'

const MORNING = '2026-12-28T00:30:00Z'   // 09:30 KST
const EARLY   = '2026-12-27T23:44:59Z'   // 08:44:59 KST

// 실행 시각에 따라 결과가 달라지지 않게 자식 프로세스의 시계를 고정한다
const fixedClock = iso => `--import=data:text/javascript,${encodeURIComponent(
  `const R=Date,N=R.parse('${iso}');globalThis.Date=class extends R{constructor(...a){a.length?super(...a):super(N)}static now(){return N}}`)}`

/** 스크립트를 실제로 실행한다. github: 아티팩트 조회 응답 */
async function run(t, logRow, { args = [], at = MORNING, github = { body: { total_count: 0 } }, rejectMail = false, dbDown = false } = {}) {
  const smtp = await fakeSmtp()
  smtp.reject = rejectMail
  const http = await fakeHttp((req, url) => {
    if (url.pathname.includes('/actions/artifacts')) return github
    if (dbDown) return { status: 400, body: { message: 'db down' } }
    return url.pathname.endsWith('/a_user_settings')
      ? { body: [{ timezone: 'Asia/Seoul', a_user_profiles: { id: 'aaaaaaaa-0000', is_active: true } }] }
      : { body: logRow ? [logRow] : [] }
  })
  t.after(() => { smtp.close(); http.close() })
  const cwd = tempDir(), output = join(cwd, 'output')
  writeFileSync(output, '')
  const r = await runNode(join(REPO, 'src/pipeline/check-delivery.js'), {
    args, cwd, env: {
      SUPABASE_URL: http.url, SUPABASE_SERVICE_KEY: 'k', ...smtpEnv(smtp), NODE_OPTIONS: fixedClock(at),
      GITHUB_TOKEN: 'gh', GITHUB_REPOSITORY: 'o/r', GITHUB_API_URL: http.url, GITHUB_OUTPUT: output,
    },
  })
  return { ...r, mails: smtp.mails.length, mail: smtp.mails[0], requests: http.requests,
    lookups: http.requests.filter(q => q.path.includes('/actions/artifacts')),
    marker: readFileSync(output, 'utf8').trim(), markerFile: existsSync(join(cwd, 'alert-sent.txt')) }
}

test('음성이 있으면 이전 알림 조회도 없이 조용히 끝난다', async t => {
  const r = await run(t, { audio_url: 'https://e.com/a.mp3' })
  assert.deepEqual([r.code, r.mails, r.marker, r.lookups.length], [0, 0, '', 0], r.out)
})

test('음성이 없으면 알림을 보내고 오늘 날짜를 남긴다', async t => {
  const r = await run(t, { audio_url: null })
  assert.deepEqual([r.code, r.mails, r.marker, r.markerFile], [1, 1, 'alert_date=2026-12-28', true], r.out)
  assert.equal(r.lookups[0].path, '/repos/o/r/actions/artifacts')
  assert.equal(r.lookups[0].url.searchParams.get('name'), 'alert-sent-2026-12-28')
})

test('회차 자체가 없어도 알림을 보낸다', async t => {
  const r = await run(t, null)
  assert.deepEqual([r.code, r.mails], [1, 1], r.out)
})

test('08:45 KST 전에는 DB도 보지 않고 조용히 끝난다', async t => {
  const r = await run(t, null, { at: EARLY })
  assert.deepEqual([r.code, r.mails, r.marker, r.requests.length], [0, 0, '', 0], r.out)
  assert.match(r.out, /08:45 KST 전/)
})

test('시각 경계는 KST 기준이고, 자정을 넘겨 늦게 돈 실행도 이른 시각으로 본다', () => {
  assert.equal(isTooEarly(new Date(EARLY)), true)
  assert.equal(isTooEarly(new Date('2026-12-27T23:45:00Z')), false)   // 08:45 KST
  assert.equal(isTooEarly(new Date('2026-12-28T14:59:00Z')), false)   // 23:59 KST
  assert.equal(isTooEarly(new Date('2026-12-28T15:00:00Z')), true)    // 다음 날 00:00 KST
})

test('오늘 이미 알렸으면 메일 없이 0으로 끝난다', async t => {
  const r = await run(t, null, { github: { body: { total_count: 1 } } })
  assert.deepEqual([r.code, r.mails, r.marker], [0, 0, ''], r.out)
  assert.match(r.out, /이미 보냄/)
})

test('이전 알림을 확인하지 못하면 알림을 보낸다', async t => {
  for (const github of [{ status: 403, body: {} }, { body: {} }]) {
    const r = await run(t, null, { github })
    assert.deepEqual([r.code, r.mails], [1, 1], r.out)
  }
})

test('메일 발송이 실패하면 표시를 남기지 않아 다음 실행이 다시 시도한다', async t => {
  const r = await run(t, null, { rejectMail: true })
  assert.deepEqual([r.code, r.mails, r.marker, r.markerFile], [1, 0, '', false], r.out)
})

test('DB 조회가 실패해도 알리되 하루 한 통 규칙을 따른다', async t => {
  const first = await run(t, null, { dbDown: true })
  assert.deepEqual([first.code, first.mails, first.marker], [1, 1, 'alert_date=2026-12-28'], first.out)
  const next = await run(t, null, { dbDown: true, github: { body: { total_count: 1 } } })
  assert.deepEqual([next.code, next.mails], [0, 0], next.out)
})

test('사용자가 여럿이어도 메일은 한 통이다', async () => {
  const alerts = [], marks = []
  const code = await checkDelivery({
    getUsers: async () => ['aaaaaaaa-1', 'bbbbbbbb-2'].map(id => ({ a_user_profiles: { id } })),
    getStatus: async id => id.startsWith('a') ? 'missing' : 'pending',
    alert: async a => { alerts.push(a); return true }, alreadyAlerted: async () => false,
    markAlerted: d => marks.push(d), today: () => '2026-12-28', now: new Date(MORNING), dryRun: false,
  })
  assert.deepEqual([code, alerts.length, marks], [1, 1, ['2026-12-28']])
  assert.match(alerts[0].errorMessage, /\[aaaaaaaa\].*\n\[bbbbbbbb\]/)
})

test('dry-run은 이른 시각에도 상태를 보여 주고 메일을 보내지 않는다', async t => {
  for (const at of [MORNING, EARLY]) {
    const r = await run(t, null, { args: ['--dry-run'], at })
    assert.deepEqual([r.code, r.mails, r.marker, r.lookups.length], [0, 0, '', 0], r.out)
    assert.match(r.out, /missing/)
  }
})
