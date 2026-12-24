import test from 'node:test'
import assert from 'node:assert/strict'
import { buildEmailHTML } from '../src/providers/email.js'
import { collectFromRSS, parseRSSItems } from '../src/collector/sources/rss.js'

test('메일 HTML은 외부 텍스트를 이스케이프하고 줄바꿈을 유지한다', () => {
  const html = buildEmailHTML({
    audioUrl: 'https://e.com/a.mp3?x=1', date: 'December 16, 2026',
    headlines: ['S&P <b>up</b>'], script: 'a < b\n\n<script>x</script>',
  })
  assert.match(html, /S&amp;P &lt;b&gt;up&lt;\/b&gt;/)
  assert.match(html, /a &lt; b<br>\n<br>\n&lt;script&gt;/)
  assert.doesNotMatch(html, /<script>|pre-wrap/)
  assert.match(html, /a\.mp3\?x=1&amp;download=/)
})

test('RSS 엔티티를 풀고 설명에서는 HTML 태그를 뺀다', () => {
  const [a, b] = parseRSSItems(`
    <item><title>S&amp;P &#39;up&#39; &#x2014; now</title><link>https://e.com/?a=1&amp;b=2</link>
      <description>&lt;a href="https://e.com/ai"&gt;Hello&lt;/a&gt;&amp;nbsp;&amp;nbsp;&lt;font&gt;NYT&lt;/font&gt;</description></item>
    <item><title><![CDATA[Use &amp; in HTML]]></title><description><![CDATA[<p>x &amp; y</p>]]></description></item>`)
  assert.equal(a.title, "S&P 'up' — now")
  assert.equal(a.link, 'https://e.com/?a=1&b=2')
  assert.equal(a.description, 'Hello NYT')
  assert.equal(b.title, 'Use &amp; in HTML')
  assert.equal(b.description, 'x & y')
})

test('날짜가 이상한 기사 하나가 피드 전체를 버리지 않는다', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(`
    <item><title>bad</title><link>https://e.com/1</link><pubDate>not a date</pubDate></item>
    <item><title>good</title><link>https://e.com/2</link><pubDate>Wed, 23 Dec 2026 20:11:55 GMT</pubDate></item>`))
  const items = await collectFromRSS([{ name: 'f', url: 'https://e.com', type: 'rss' }])
  assert.equal(items.length, 2)
  assert.ok(!Number.isNaN(Date.parse(items[0].published_at)))
  assert.equal(items[1].published_at, '2026-12-23T20:11:55.000Z')
})
