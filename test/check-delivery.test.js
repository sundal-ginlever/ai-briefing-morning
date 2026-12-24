import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { REPO, fakeHttp, fakeSmtp, runNode, smtpEnv } from './helpers.js'

async function run(t, logRow, args = []) {
  const smtp = await fakeSmtp()
  const http = await fakeHttp((req, url) => url.pathname.endsWith('/a_user_settings')
    ? { body: [{ timezone: 'Asia/Seoul', a_user_profiles: { id: 'aaaaaaaa-0000', is_active: true } }] }
    : { body: logRow ? [logRow] : [] })
  t.after(() => { smtp.close(); http.close() })
  const r = await runNode(join(REPO, 'src/pipeline/check-delivery.js'), {
    args, env: { SUPABASE_URL: http.url, SUPABASE_SERVICE_KEY: 'k', ...smtpEnv(smtp) },
  })
  return { ...r, mails: smtp.mails.length }
}

test('음성이 있으면 조용히 끝난다', async t => {
  const r = await run(t, { audio_url: 'https://e.com/a.mp3' })
  assert.deepEqual([r.code, r.mails], [0, 0], r.out)
})

test('음성이 없으면 알림을 보낸다', async t => {
  const r = await run(t, { audio_url: null })
  assert.deepEqual([r.code, r.mails], [1, 1], r.out)
})

test('회차 자체가 없어도 알림을 보낸다', async t => {
  const r = await run(t, null)
  assert.deepEqual([r.code, r.mails], [1, 1], r.out)
})

test('dry-run은 문제가 있어도 메일을 보내지 않는다', async t => {
  const r = await run(t, null, ['--dry-run'])
  assert.deepEqual([r.code, r.mails], [0, 0], r.out)
  assert.match(r.out, /missing/)
})
