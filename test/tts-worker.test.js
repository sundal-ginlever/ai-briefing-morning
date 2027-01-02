// 워커 전체를 가짜 DB·저장소·메일·모델로 실행한다. 실제 합성과 네트워크는 없다.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { REPO, fakeHttp, fakeSmtp, runNode, smtpEnv, tempDir } from './helpers.js'

const WORKER = join(REPO, 'src/local/tts-worker.js')
const PYTHON = execFileSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim()
const WARMUP = 'This is a brief warm-up pass.'
const SCRIPT = ['Hello one.', 'Story two.', 'Story three.', 'Bye four.']
const USER   = 'aaaaaaaa-0000-0000-0000-000000000000'
const alive  = pid => { try { process.kill(pid, 0); return true } catch { return false } }

async function setup(t) {
  const dir = tempDir()
  const s = {
    dir, uploads: [], uploadFails: false,
    row: { id: 1, user_id: USER, date: '2027-01-02', script: SCRIPT.join('\n\n'), articles: [], audio_url: null },
    segDir: join(dir, '.tts-segments', 'aaaaaaaa-2027-01-02'),
  }
  const bin = join(dir, 'bin'), voices = join(dir, 'voices')
  mkdirSync(bin); mkdirSync(voices)
  writeFileSync(join(bin, 'ollama'), '#!/bin/sh\necho NAME\n')
  writeFileSync(join(bin, 'ffmpeg'), '#!/bin/sh\nfor last; do :; done\ncp "$3" "$last"\n')
  for (const f of ['ollama', 'ffmpeg']) chmodSync(join(bin, f), 0o755)
  for (const v of ['en-Maya_woman', 'en-Frank_man', 'en-Alice_woman', 'en-Carter_man']) writeFileSync(join(voices, `${v}.wav`), v)

  const smtp = await fakeSmtp()
  const http = await fakeHttp((req, url, body) => {
    if (url.pathname.startsWith('/storage/')) {
      if (s.uploadFails) return { status: 400, body: { message: 'storage down' } }
      s.uploads.push(body)
      return { body: { Key: 'k', Id: 'i' } }
    }
    if (url.pathname.endsWith('/a_user_settings')) return { body: [{ delivery_email: 'u@example.com' }] }
    if (url.pathname.endsWith('/a_briefing_logs')) {
      if (req.method === 'PATCH') { Object.assign(s.row, JSON.parse(body)); return { status: 200, body: [] } }
      return { body: url.searchParams.get('audio_url') === 'is.null' && s.row.audio_url ? [] : [s.row] }
    }
  })
  t.after(() => { smtp.close(); http.close() })

  const log = join(dir, 'synth.log')
  s.env = (extra = {}) => ({
    PATH: `${bin}${delimiter}${process.env.PATH}`,
    SUPABASE_URL: http.url, SUPABASE_SERVICE_KEY: 'k', STORAGE_PROVIDER: 'supabase', ...smtpEnv(smtp),
    TTS_STATE_DIR: dir, VIBEVOICE_PYTHON: PYTHON, VIBEVOICE_MODEL: 'model-a', VIBEVOICE_VOICES_DIR: voices,
    VIBEVOICE_DTYPE: 'float32', VIBEVOICE_GPU_BUSY_PCT: '101', VIBEVOICE_MIN_FREE_PCT: '0', VIBEVOICE_GPU_SAMPLE_MS: '1',
    PYTHONPATH: join(REPO, 'test/fixtures/python-stubs'), PYTHONDONTWRITEBYTECODE: '1', STUB_LOG: log, ...extra,
  })
  /** 한 회차 실행 → 이번에 새로 합성한 문단 목록 */
  s.run = async extra => {
    writeFileSync(log, '')
    const r = await runNode(WORKER, { env: s.env(extra) })
    return { ...r, synth: readFileSync(log, 'utf8').split('\n').filter(Boolean) }
  }
  s.timeoutAt = text => s.run({ STUB_HANG: text, VIBEVOICE_TIMEOUT_MS: '3000' })
  s.briefings = () => smtp.mails.filter(m => /^To: u@example\.com/m.test(m)).length
  return s
}

test('타임아웃 뒤에는 끝난 문단을 재사용하고, 결과는 한 번에 만든 것과 같으며 메일은 한 번만 간다', async t => {
  const once = await setup(t)
  const full = await once.run()
  assert.deepEqual(full.synth, [WARMUP, ...SCRIPT], full.out)

  const s = await setup(t)
  const first = await s.timeoutAt('three')
  assert.match(first.out, /타임아웃/)
  assert.equal(s.briefings(), 0)
  assert.equal(s.row.audio_url, null)
  assert.equal(readdirSync(s.segDir).length, 2)
  assert.equal(existsSync(join(s.dir, '.tts-relay.pid')), false)

  const second = await s.run()
  assert.deepEqual(second.synth, [WARMUP, 'Story three.', 'Bye four.'], second.out)
  assert.deepEqual(s.uploads, once.uploads)
  assert.equal(s.row.duration_ms, once.row.duration_ms)
  assert.equal(s.briefings(), 1)
  assert.equal(existsSync(s.segDir), false)

  const third = await s.run()
  assert.deepEqual(third.synth, [])
  assert.equal(s.briefings(), 1)
  assert.equal(s.uploads.length, 1)
})

test('바뀐 문단과 깨진 파일은 다시 합성한다', async t => {
  const s = await setup(t)
  await s.timeoutAt('four')
  const files = readdirSync(s.segDir).sort()
  assert.equal(files.length, 3)
  const broken = join(s.segDir, files[0])
  const bytes = readFileSync(broken)
  bytes[bytes.length - 1] ^= 1
  writeFileSync(broken, bytes)
  s.row.script = s.row.script.replace('Story two.', 'Story two, updated.')

  const r = await s.run()
  assert.deepEqual(r.synth, [WARMUP, 'Hello one.', 'Story two, updated.', 'Bye four.'], r.out)
  assert.match(r.out, /저장본이 손상되어/)
})

for (const [name, env] of [['모델', { VIBEVOICE_MODEL: 'model-b' }], ['정밀도', { VIBEVOICE_DTYPE: 'float16' }]]) {
  test(`${name} 설정이 바뀌면 재사용하지 않는다`, async t => {
    const s = await setup(t)
    await s.timeoutAt('three')
    const r = await s.run(env)
    assert.deepEqual(r.synth, [WARMUP, ...SCRIPT], r.out)
  })
}

test('업로드만 실패하면 다음 회차는 모델을 부르지 않고 저장본으로 끝낸다', async t => {
  const s = await setup(t)
  s.uploadFails = true
  await s.run()
  assert.equal(s.briefings(), 0)
  assert.equal(readdirSync(s.segDir).length, 4)
  s.uploadFails = false
  const r = await s.run()
  assert.deepEqual(r.synth, [], r.out)
  assert.equal(s.briefings(), 1)
})

test('워커가 종료 신호를 받으면 파이썬도 함께 종료된다', async t => {
  const s = await setup(t)
  const pidFile = join(s.dir, '.tts-relay.pid')
  const worker = spawn(process.execPath, [WORKER], { cwd: s.dir, env: s.env({ STUB_HANG: 'one' }), stdio: 'ignore' })
  const until = async ok => {
    for (let i = 0; i < 150 && !ok(); i++) await new Promise(r => setTimeout(r, 100))
    assert.ok(ok())
  }
  await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8'))
  const pid = Number(readFileSync(pidFile, 'utf8'))
  worker.kill('SIGTERM')
  await until(() => !alive(pid))
})
