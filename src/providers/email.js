// src/providers/email.js
// Sends the daily briefing email with audio link.

import { config } from '../../config/index.js'
import { logger } from '../utils/logger.js'
import { CREDITS_NOTE, creditText } from '../utils/credits.js'

/**
 * Send briefing delivery email.
 * @param {object} params
 * @param {string} params.audioUrl    - Link to the MP3
 * @param {string} params.script      - Briefing text (shown in email body)
 * @param {string[]} params.headlines - Article titles for quick preview
 * @param {object[]} [params.credits] - 출처 표시 (utils/credits.js)
 * @param {string} params.date        - "April 24, 2025"
 */
export async function sendBriefingEmail({ audioUrl, script, headlines, credits = [], date, to }) {
  if (config.email.provider === 'none') {
    logger.info('[email] provider=none, skipping delivery')
    return
  }

  logger.info(`[email] sending to ${to ?? config.email.to}...`)

  const { createTransport } = await import('nodemailer')
  const transporter = createTransport({
    host: config.email.smtp.host,
    port: config.email.smtp.port,
    secure: config.email.smtp.port === 465,
    auth: {
      user: config.email.smtp.user,
      pass: config.email.smtp.pass,
    },
  })

  const html = buildEmailHTML({ audioUrl, script, headlines, credits, date })
  const text = buildEmailText({ audioUrl, script, headlines, credits, date })

  const fromAddress = config.email.from || config.email.smtp.user
  const info = await transporter.sendMail({
    from:    `"Morning Briefing" <${fromAddress}>`,
    to:      to ?? config.email.to,
    subject: `☀️ Morning Briefing — ${date}`,
    text,
    html,
    attachments: [
      {
        filename: `briefing-${date.replace(/[^a-zA-Z0-9]/g, '-')}.md`,
        content: `# Morning Briefing — ${date}\n\n${headlines.map((h, i) => `## ${i+1}. ${h}`).join('\n\n')}\n\n---\n\n## Full Script\n\n${script}${creditLines(credits).map(l => `\n\n${l}`).join('')}`,
        contentType: 'text/markdown',
      },
    ],
  })

  logger.info(`[email] sent messageId=${info.messageId}`)
}

// ─── 실패 알림 ────────────────────────────────────────────────────────────────

/**
 * 파이프라인 실패 시 관리자에게 알림 이메일 발송.
 * SMTP 미설정 시 조용히 skip. 실제로 보냈을 때만 true.
 */
export async function sendFailureAlert({ userId, errorMessage, date }) {
  if (config.email.provider === 'none' || !config.email.smtp.user) return false

  const to = config.email.from || config.email.smtp.user
  const userTag = userId ? userId.slice(0, 8) : 'default'

  try {
    const { createTransport } = await import('nodemailer')
    const transporter = createTransport({
      host:   config.email.smtp.host,
      port:   config.email.smtp.port,
      secure: config.email.smtp.port === 465,
      auth:   { user: config.email.smtp.user, pass: config.email.smtp.pass },
    })
    await transporter.sendMail({
      from:    `"Morning Briefing Alert" <${config.email.smtp.user}>`,
      to,
      subject: `🚨 Briefing Pipeline Failed — ${date} [${userTag}]`,
      text:    `파이프라인 실패\n\n날짜: ${date}\n유저: ${userTag}\n\n오류:\n${errorMessage}`,
    })
    logger.info(`[email] failure alert sent to ${to}`)
    return true
  } catch (e) {
    logger.warn(`[email] failed to send failure alert: ${e.message}`)
    return false
  }
}

// ─── Templates ───────────────────────────────────────────────────────────────

/** Supabase Storage 다운로드 강제 파라미터 부착 (URL에 쿼리 유무 모두 대응) */
function withDownloadParam(url) {
  return `${url}${url.includes('?') ? '&' : '?'}download=`
}

/** HTML 이스케이프. 뉴스 제목과 LLM 대본은 외부 텍스트라 <, & 등이 섞일 수 있다. */
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** 글로 쓰는 출처 표시. 표시할 출처가 없으면 빈 배열 */
function creditLines(credits) {
  return credits.length > 0 ? ['Sources', ...credits.map(creditText), CREDITS_NOTE] : []
}

export function buildEmailHTML({ audioUrl, script, headlines, credits = [], date }) {
  const creditsHtml = credits.length > 0
    ? `<h2 style="font-size:14px;margin-top:24px">Sources</h2>
  <ul style="padding-left:20px;font-size:12px;line-height:1.6;color:#555">${credits.map(c => `<li><a href="${escapeHtml(c.url)}">${escapeHtml(c.title)}</a> — ${escapeHtml(c.by)}${
    c.license ? ` (<a href="${escapeHtml(c.licenseUrl)}">${escapeHtml(c.license)}</a>)` : ''}</li>`).join('')}</ul>
  <p style="font-size:12px;color:#555">${escapeHtml(CREDITS_NOTE)}</p>`
    : ''

  const headlineItems = headlines
    .map(h => `<li style="margin-bottom:6px">${escapeHtml(h)}</li>`)
    .join('')

  // 줄바꿈은 이스케이프한 뒤에 <br>로 바꾼다. white-space:pre-wrap은 Outlook 일부 버전이
  // 무시해 문단이 붙으므로 쓰지 않는다(함께 쓰면 줄바꿈이 두 배가 된다).
  const scriptHtml = escapeHtml(script).replace(/\r?\n/g, '<br>\n')

  const audioSection = audioUrl && !audioUrl.startsWith('file://')
    ? `<div style="margin:24px 0;text-align:center">
        <a href="${escapeHtml(withDownloadParam(audioUrl))}"
           style="background:#0f172a;color:#fff;padding:14px 32px;
                  border-radius:8px;text-decoration:none;font-size:16px;
                  font-weight:600;display:inline-block;box-shadow: 0 4px 6px -1px rgba(0,0,0,0.1)">
          📥 Download Briefing (음성 파일 다운로드)
        </a>
        <p style="color:#64748b;font-size:12px;margin-top:12px;line-height:1.5">
          * 이메일 앱 내부 재생은 스마트폰 화면이 꺼지면 끊길 수 있습니다.<br/>
          음성을 다운로드해 플레이어로 들으시거나, <b>대시보드 웹페이지</b> 혹은 <b>팟캐스트</b>를 이용해 주세요!
        </p>
      </div>`
    : '<p style="color:#888">(Audio not available — script below)</p>'

  return `
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;
             max-width:600px;margin:0 auto;padding:24px;color:#1a1a1a">
  <h1 style="font-size:22px;margin-bottom:4px">☀️ Morning Briefing</h1>
  <p style="color:#888;margin-top:0">${escapeHtml(date)}</p>
  <hr style="border:none;border-top:1px solid #eee;margin:20px 0">

  <h2 style="font-size:16px">Today's Stories</h2>
  <ul style="padding-left:20px;line-height:1.7">${headlineItems}</ul>

  ${audioSection}

  <details style="margin-top:24px">
    <summary style="cursor:pointer;color:#555;font-size:14px">
      Read the script
    </summary>
    <p style="font-size:14px;line-height:1.8;
              color:#333;background:#f9f9f9;padding:16px;border-radius:8px;
              margin-top:12px">${scriptHtml}</p>
  </details>
  ${creditsHtml}
  <p style="color:#ccc;font-size:12px;margin-top:32px">
    Morning Briefing • auto-generated
  </p>
</body>
</html>`
}

function buildEmailText({ audioUrl, script, headlines, credits = [], date }) {
  return [
    `Morning Briefing — ${date}`,
    '',
    "Today's Stories:",
    ...headlines.map((h, i) => `${i + 1}. ${h}`),
    '',
    audioUrl && !audioUrl.startsWith('file://')
      ? `Download: ${withDownloadParam(audioUrl)}`
      : '(Audio not available)',
    '',
    '--- Script ---',
    script,
    ...creditLines(credits).flatMap(l => ['', l]),
  ].join('\n')
}
