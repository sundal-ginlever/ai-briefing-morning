import test from 'node:test'
import assert from 'node:assert/strict'
import { findUnsupportedNumbers } from '../src/pipeline/number-check.js'
import { buildSelectionReport } from '../src/pipeline/selection-report.js'

test('숫자 확인: 표기가 달라도 같은 값이면 통과한다', () => {
  const ok = (script, title) => assert.deepEqual(findUnsupportedNumbers(script, [{ title }]), [], script)
  ok('gets one point zero five billion tokens', 'gets 1.05B LUNC')
  ok('a sixty-three thousand square foot lease', '63,000-Square-Foot Lease')
  ok('forty million dollars', 'Secures $40MM')
  ok('sees it at two hundred sixty-two dollars', 'at $262')
  ok('two thousand, one hundred, and fifty-four dollars', '$2,154')
  ok('two thousand one hundred and fifty-four dollars', '$2,154')
  ok('a gain of twenty two hundred fifteen percent', 'Surged 2,215%')
  ok('in twenty twenty-six, and nineteen ninety-nine', 'from 1999 to 2026')
  ok('December twenty-ninth through thirtieth. First up', 'December 29-30')
  ok('It is one of the 5 largest', 'five largest')
  ok('six point one two million Ethereum', 'about 6.12 million ETH')
})

test('숫자 확인: 자료에 없는 숫자만 한 번씩 알린다', () => {
  assert.deepEqual(
    findUnsupportedNumbers('Shares fell thirty percent. Yes, thirty percent, to $45, after seven days.', [{ title: 'Shares fall 7%', description: '' }]),
    ['$45', 'thirty'].map(s => s.replace('$', '')))
})

test('숫자 확인 결과가 선정 리포트에 남는다 (폴백 경로 포함)', () => {
  const base = { articles: [], userId: 'u1', date: '2026-12-29' }
  for (const report of [{}, { fallback: true }]) {
    assert.match(buildSelectionReport({ ...base, report, unsupportedNumbers: ['thirty'] }), /자료에 없는 것: thirty/)
    assert.match(buildSelectionReport({ ...base, report, unsupportedNumbers: [] }), /숫자는 모두 기사 자료에 있음/)
    assert.doesNotMatch(buildSelectionReport({ ...base, report }), /대본의 숫자/)
  }
})
