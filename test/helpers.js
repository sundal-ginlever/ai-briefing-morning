// test/helpers.js
// 실제 Supabase·메일·LLM을 건드리지 않도록 localhost에 띄우는 가짜 서버들.

import { createServer } from 'node:http'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
export const tempDir = () => mkdtempSync(join(tmpdir(), 'briefing-test-'))

const listen = server => new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)))

/** Supabase REST·Storage와 Ollama 흉내. handler(req, url, body) → { status, body } */
export async function fakeHttp(handler) {
  const requests = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const url  = new URL(req.url, 'http://localhost')
    const body = Buffer.concat(chunks).toString()
    requests.push({ method: req.method, path: url.pathname, url, body })
    const out = handler(req, url, body) ?? { status: 404, body: { message: 'not stubbed' } }
    res.writeHead(out.status ?? 200, { 'Content-Type': 'application/json', ...out.headers })
    res.end(req.method === 'HEAD' ? undefined : JSON.stringify(out.body ?? []))
  })
  const port = await listen(server)
  return { url: `http://127.0.0.1:${port}`, requests, close: () => server.close() }
}

/** 받은 메일을 모아 두는 SMTP 서버. reject=true면 수신자를 거부한다. */
export async function fakeSmtp() {
  const state = { mails: [], reject: false }
  const server = net.createServer(sock => {
    let buf = '', data = null
    sock.on('error', () => {})
    sock.write('220 test ESMTP\r\n')
    sock.on('data', chunk => {
      buf += chunk
      let i
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i)
        buf = buf.slice(i + 2)
        if (data) {
          if (line === '.') { state.mails.push(data.join('\n')); data = null; sock.write('250 queued\r\n') }
          else data.push(line)
        }
        else if (/^EHLO/i.test(line)) sock.write('250-test\r\n250 AUTH PLAIN\r\n')
        else if (/^AUTH/i.test(line)) sock.write('235 ok\r\n')
        else if (/^RCPT/i.test(line)) sock.write(state.reject ? '550 rejected\r\n' : '250 ok\r\n')
        else if (/^DATA/i.test(line)) { data = []; sock.write('354 go\r\n') }
        else if (/^QUIT/i.test(line)) sock.end('221 bye\r\n')
        else sock.write('250 ok\r\n')
      }
    })
  })
  state.port  = await listen(server)
  state.close = () => server.close()
  return state
}

/** 실제 .env가 섞이지 않게 빈 폴더와 깨끗한 환경변수로 스크립트를 실행한다. */
export function runNode(script, { args = [], env = {}, cwd = tempDir() } = {}) {
  return new Promise(resolve => {
    const proc = spawn(process.execPath, [script, ...args], { cwd, env: { PATH: process.env.PATH, PUBLISHER_FEEDS: 'off', ...env } })
    let out = ''
    proc.stdout.on('data', c => { out += c })
    proc.stderr.on('data', c => { out += c })
    proc.on('close', code => resolve({ code, out, cwd }))
  })
}

export const smtpEnv = smtp => ({
  EMAIL_PROVIDER: 'smtp', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.port),
  SMTP_USER: 'alert@example.com', SMTP_PASS: 'x', EMAIL_FROM: 'alert@example.com',
})
