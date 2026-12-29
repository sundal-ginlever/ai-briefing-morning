// src/pipeline/number-check.js
// 대본에 나온 숫자가 기사 자료에 있는지 확인한다. 경고용이라 브리핑을 막지 않는다.
// 영어 대본의 풀어 쓴 숫자("sixty-three thousand")까지 읽고, 다른 언어는 아라비아 숫자만 본다.

const UNITS = Object.fromEntries(
  ('zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen ' +
   'sixteen seventeen eighteen nineteen').split(' ').map((w, i) => [w, i]))
const TENS = Object.fromEntries(
  'twenty thirty forty fifty sixty seventy eighty ninety'.split(' ').map((w, i) => [w, (i + 2) * 10]))
const ORDINALS = Object.fromEntries(
  'first second third fourth fifth sixth seventh eighth ninth'.split(' ').map((w, i) => [w, i + 1]))
const SCALES = { thousand: 1e3, million: 1e6, billion: 1e9, trillion: 1e12 }
const SUFFIX = { k: 1e3, m: 1e6, mm: 1e6, mn: 1e6, b: 1e9, bn: 1e9, t: 1e12, tn: 1e12, ...SCALES }

const round = n => Number(n.toPrecision(12))

/** 아라비아 숫자. "$1.05B" → 1050000000, "63,000" → 63000 */
function digitNumbers(text) {
  const re = /\d+(?:,\d{3})*(?:\.\d+)?(?:[\s-]?(thousand|million|billion|trillion)\b|(k|mm|mn|m|bn|b|tn|t)\b)?/gi
  return [...text.matchAll(re)].map(m => {
    const unit = (m[1] || m[2] || '').toLowerCase()
    return { text: m[0], value: round(parseFloat(m[0].replace(/,/g, '')) * (SUFFIX[unit] ?? 1)) }
  })
}

/** 이어진 숫자 단어 묶음 하나를 값으로. "twenty twenty-six"처럼 읽는 연도도 처리한다. */
function wordsToValue(words) {
  let total = 0, group = 0, last = null
  for (let i = 0; i < words.length; i++) {
    const w = words[i]
    if (w === 'point') {
      let digits = ''
      while (words[i + 1] in UNITS && UNITS[words[i + 1]] < 10) digits += UNITS[words[++i]]
      group += Number(`0.${digits || 0}`)
    }
    else if (w === 'hundred') group = (group || 1) * 100
    else if (w in SCALES) { total += (group || 1) * SCALES[w]; group = 0 }
    else {
      const n = UNITS[w] ?? TENS[w]
      // 앞 두 자리가 끝났는데 다시 두 자리가 오면 연도식 읽기다 (nineteen ninety, twenty twenty-six)
      if (group >= 10 && group < 100 && n >= 10 && last !== 'hundred') group = group * 100 + n
      else group += n
    }
    last = w
  }
  return round(total + group)
}

/** 풀어 쓴 영어 숫자. 숫자가 아닌 "one"(one of the…)과 "point"만 있는 경우는 뺀다. */
function wordNumbers(text) {
  const isNumber = w => w in UNITS || w in TENS
  // 날짜 "twenty-ninth"는 29로 읽는다. 홀로 쓰인 서수(first up)는 숫자로 보지 않는다.
  const cardinal = text.toLowerCase().replace(/(?<=\b[a-z]+ty-)[a-z]+/g, w => Object.keys(UNITS)[ORDINALS[w]] ?? w)
    // "thirteen dollars and forty-eight cents"는 13.48. 다섯 센트는 "zero five"로 읽어야 자리가 맞는다
    .replace(/\bdollars?,? and ([a-z]+(?:[\s-][a-z]+)?) cents?\b/g, (whole, words) => {
      const cents = wordsToValue(words.split(/[\s-]/).filter(w => w in UNITS || w in TENS))
      const names = Object.keys(UNITS)
      return cents > 0 && cents < 100 ? `point ${names[Math.floor(cents / 10)]} ${names[cents % 10]} dollars` : whole
    })
  const tokens = [...cardinal.matchAll(/[a-z]+|[^a-z\s-]+/g)].map(m => m[0])
  const out = []
  for (let i = 0; i < tokens.length; i++) {
    if (!isNumber(tokens[i])) continue
    const run = [tokens[i]]
    for (;;) {
      const next = tokens[i + 1]
      if (isNumber(next) || next === 'hundred' || next in SCALES) run.push(tokens[++i])
      else if (next === 'point' && isNumber(tokens[i + 2])) run.push(tokens[++i])
      else if (next === 'and' && ['hundred', 'thousand'].includes(run.at(-1)) && isNumber(tokens[i + 2])) i++
      // "two thousand, one hundred, and fifty-four"처럼 쉼표로 끊어 쓴 큰 수
      else if (next === ',' && (run.at(-1) === 'hundred' || run.at(-1) in SCALES)) {
        const skip = tokens[i + 2] === 'and' ? 2 : 1
        if (!isNumber(tokens[i + 1 + skip])) break
        i += skip
      }
      else break
    }
    if (run.length === 1 && run[0] === 'one') continue
    out.push({ text: run.join(' '), value: wordsToValue(run) })
  }
  return out
}

/** 대본에 있지만 기사 자료에 없는 숫자 표현 목록 (중복 제거) */
export function findUnsupportedNumbers(script, articles) {
  const material = articles.map(a => `${a.title || ''} ${a.description || ''}`).join('\n')
  const known = new Set([...digitNumbers(material), ...wordNumbers(material)].map(n => n.value))
  const unknown = [...digitNumbers(script), ...wordNumbers(script)].filter(n => !known.has(n.value))
  return [...new Set(unknown.map(n => n.text))]
}
