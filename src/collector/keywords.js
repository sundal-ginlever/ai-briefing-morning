// src/collector/keywords.js
// 키워드 매칭·검색 규칙.
// 단어 경계(\b)만으로는 다른 뜻의 약어·고유명사와 구분되지 않는 키워드는
// 기사에 문맥(context) 단어가 함께 있을 때만 매칭하고, Google News 검색어도 문맥으로 좁힌다.

/**
 * 문맥이 필요한 키워드 규칙 (키: 소문자 키워드).
 *  - context: 기사 제목·설명에 함께 있어야 하는 문맥 (\b 키워드만으로는 오매칭되는 경우)
 *  - search : Google News RSS에 보낼 검색어 (키워드 그대로 쓰면 무관한 기사가 검색 상위를 차지할 때)
 * 규칙이 없는 키워드는 기존처럼 단어 경계(\b) 매칭을 그대로 쓴다.
 */
export const KEYWORD_RULES = {
  // TVL은 DeFi의 Total Value Locked로만 쓰이지 않는다 —
  // 캘리포니아 고교 스포츠 리그 Trans Valley League(ALL-TVL, TVL home opener),
  // 공항 코드 KTVL, 지역 방송(TVL), 해운사 TVL, Capita TVL 등과 겹친다.
  // 실제 오매칭: 2026-12-24 "Ripon trio takes TVL 'Most Outstanding' awards"(Manteca Bulletin),
  //            2026-12-25 "Orestimba boys' soccer ... TVL home opener"(Westside Connect),
  //            그 밖에 2026-08~12 슬롯[defi] 선택 69건 중 18건이 고교 스포츠·지역 방송 등 무관한 기사였다.
  // DeFi 문맥(DeFi/crypto/프로토콜·체인·스테이블코인·토큰 이름)이 함께 있을 때만 TVL로 인정한다.
  // 스포츠 기사에도 흔한 말은 문맥으로 쓰지 않는다: deficit·defiance(defi*), yielded(yield*),
  // spark, blast, 인명 Sol, 4월 약자 Apr. NEAR도 일반 단어 near와 구분되지 않아 넣지 않고,
  // 대신 TVL에 붙은 달러 금액("TVL Drops to $191M", "$120M TVL")을 문맥으로 인정한다.
  tvl: {
    context: /\b(?:defi|defillama|the defiant|crypto\w*|blockchain|on-?chain|protocols?|staking|staked|yields?|liquidity|lending|borrow\w*|deposits?|inflows?|stablecoins?|tokens?|tokeni[sz]ed|rwas?|ethereum|ether|eth|bitcoin|btc|dogecoin|solana|sui|tron|trx|bnb|usdc|usdt0?|usds|usde|stusdt|aave|lido|ondo|uniswap|pancakeswap|sunswap|sushiswap|jupiter|kamino|eigenlayer|pendle|hyperliquid|meteora|monad|starknet|binance|coinbase|morpho|convex|ethena|bittensor|maple finance|robinhood chain|bnb chain|layer-?[12]s?|l2s?|validators?|dex(?:es)?|dapps?|smart contracts?|wallets?|collateral|apy|fdv|perpetuals?|total value locked|locked value)\b|\$\d[\d.,]*\s?(?:[kmbt]|million|billion|trillion)\s+(?:in\s+)?TVL\b|\bTVL\s+(?:\w+\s+){0,2}\$\d[\d.,]*\s?(?:[kmbt]|million|billion|trillion)\b/i,
    // Google News "q=TVL" 상위 10건 중 절반 가까이가 고교 스포츠·공항 코드 기사라
    // 정작 DeFi TVL 기사가 밀렸다. 문맥 검색어로 좁히면 상위 10건이 모두 DeFi TVL 기사다.
    search: 'TVL (DeFi OR crypto OR blockchain OR "total value locked")',
  },
}

/**
 * 단어 경계(\b) 기준 매칭. 대소문자 무시.
 * 'AI'가 'brain'/'Cain'/'again' 등에 부분 매칭되던 문제를 방지한다.
 */
export function wordBoundaryMatch(text, keyword) {
  const esc = String(keyword).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`\\b${esc}\\b`, 'i').test(text)
}

/**
 * 키워드가 기사 텍스트에 맞는지 — 단어 경계 + (규칙이 있으면) 문맥 단어.
 * 문맥은 매체 이름까지 포함한 글에서 찾을 수 있게 따로 받는다.
 */
export function keywordMatches(text, keyword, contextText = text) {
  if (!wordBoundaryMatch(text, keyword)) return false
  const rule = KEYWORD_RULES[String(keyword).trim().toLowerCase()]
  return rule?.context ? rule.context.test(contextText) : true
}

/**
 * 구글 뉴스 기사를 제목·매체 이름·나머지 설명으로 나눈다.
 * 키워드 매칭(매체 이름 "DeFi Rate"의 미식축구 기사가 DeFi로 걸린 적이 있음)과 대본 자료에 쓴다.
 *
 * 구글 뉴스 제목은 "제목 - 매체", 설명은 "제목 매체 …"로 시작한다. 제목이나 매체 이름에
 * " - "가 들어 있어도 되도록 설명과 맞는 위치에서 자르고, 맞는 곳이 없으면 마지막 " - "에서 자른다.
 * 구글 뉴스가 아닌 기사는 그대로 두고 출처를 매체로 본다.
 */
export function splitPublisher({ title, description, source_name: source }) {
  title = title || ''
  description = description || ''
  if (!/^Google News\b/.test(source || '')) return { headline: title, publisher: source || '', body: description }

  const squash = s => s.replace(/\s+/g, ' ').trim()
  const desc = squash(description)
  for (let i = title.indexOf(' - '); i > 0; i = title.indexOf(' - ', i + 1)) {
    const lead = squash(`${title.slice(0, i)} ${title.slice(i + 3)}`)
    if (desc === lead || desc.startsWith(`${lead} `)) {
      return { headline: title.slice(0, i), publisher: title.slice(i + 3), body: desc.slice(lead.length).trim() }
    }
  }
  const last = title.lastIndexOf(' - ')
  return last > 0
    ? { headline: title.slice(0, last), publisher: title.slice(last + 3), body: description }
    : { headline: title, publisher: '', body: description }
}

/** 기사(제목+설명)가 키워드에 맞는지. 매체 이름은 키워드로 세지 않고 문맥으로만 쓴다. */
export function articleMatches(article, keyword) {
  const { headline, body } = splitPublisher(article)
  return keywordMatches(
    `${headline} ${body}`, keyword, `${article.title || ''} ${article.description || ''}`
  )
}

/** 기사(제목+설명)에서 매칭되는 키워드 목록 */
export function matchedKeywords(article, keywords) {
  return keywords.filter(k => articleMatches(article, k))
}

/** Google News RSS 검색어. 문맥 규칙이 있는 키워드만 좁힌 검색어를 쓴다. */
export function keywordSearchQuery(keyword) {
  const rule = KEYWORD_RULES[String(keyword).trim().toLowerCase()]
  return rule?.search ?? keyword
}
