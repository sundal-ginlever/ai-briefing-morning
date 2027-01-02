# Morning Briefing ☀️

매일 아침 뉴스를 모아 AI가 약 3분짜리 영어 브리핑 대본을 쓰고, 맥미니의 VibeVoice로
음성을 만들어 메일·웹페이지·팟캐스트로 전달하는 개인 자동화 서비스입니다.

```
GitHub Actions (2시간마다)                맥미니 (cron)                      Vercel (공개, 읽기 전용)
──────────────────────────                ──────────────────────             ────────────────────────
RSS·구글 뉴스·NewsAPI → a_news_pool        04:00 대본이 없으면 재트리거         /                  지난 방송 듣기
기사 선정 → Gemini 대본                    04:20 음성 생성·업로드·메일          /api/history       최근 30회
  → a_briefing_logs (audio_url 없음)  ──▶  05:00, 08:00 따라잡기          ──▶  /api/feed/<id>.xml 팟캐스트 RSS
  → briefings/*.md 커밋                      → audio_url 갱신
                    ▲
오전(KST) 음성이 없으면 알림 메일 (check-delivery.yml)
```

DB·음성 저장소는 Supabase입니다. `a_briefing_logs`에서 `audio_url`이 빈 행이 맥미니의 작업 대기열입니다.

## 하루 흐름 (KST)

| 시각 | 어디서 | 무엇을 |
|------|--------|--------|
| 2시간마다 | Actions `daily-briefing.yml` | 뉴스 수집. 예약 시각(현재 03시)부터 6시간 안이고 오늘 대본이 없으면 대본 생성 |
| 04:00 | 맥미니 `check-and-retrigger.js` | 오늘 대본이 없으면 워크플로를 직접 실행 (GitHub 예약은 자주 늦거나 빠짐) |
| 04:20 | 맥미니 `tts-worker.js` | 음성 생성(약 15~25분) → 업로드 → 메일 |
| 05:00, 08:00 | 맥미니 `tts-worker.js` | 실패·지연분 따라잡기 (최근 3일). 할 일이 없으면 바로 종료 |
| 08:45 이후 | Actions `check-delivery.yml` | 오늘 음성이 없으면 알림 메일(하루 한 통). 맥미니가 꺼져 있어도 동작. GitHub 예약이 자주 늦거나 빠져 03:23~12:23에 매시간 걸어 두며, 시각은 보장되지 않음 |
| 일요일 03:20 | 맥미니 `prune-audio.js` | 40일 지난 음성 파일 삭제 |

## 기사 선정

최근 24시간에 수집한 기사에서 주제별 5개 자리를 채웁니다. 키워드는 제목과 설명에서 찾되 구글 뉴스가 붙인
매체 이름은 빼고 봅니다. 발행한 지 3일(`src/collector/pool-reader.js`의
`MAX_ARTICLE_AGE_DAYS`)이 넘은 기사는 뺍니다. 최신 기사만으로 5개가 안 되면 그보다 오래된 기사 중 최신순으로 채우고,
선정 리포트(`briefings/_reports/`)에 제외한 수와 채운 기사를 표시합니다.

### 허용 출처 (기본 꺼짐)

`BRIEFING_SOURCES`로 기사 출처를 고릅니다. 기본값 `current`는 위의 방식 그대로입니다.

| 값 | 방송 | 선정 리포트 |
|----|------|-------------|
| `current` | 기존 출처 | 기존과 같음 |
| `compare` | 기존 출처 | 새 출처만 썼다면 골랐을 5개를 함께 적음 |
| `permitted` | 새 출처만. 모자라면 짧게 나가고, 하나도 없으면 실패 알림 | 새 출처 기준 |

새 출처는 약관이 재사용을 허용하는 EFF, GOV.UK, EU 디지털 전략, NIST, 미국 연준, Bitcoin Optech, arXiv 초록과
GNews 제목 검색입니다(`src/collector/permitted.js`, 약관 확인일 2026-12-29).

- 대본을 만들 때 한 번만 읽고 `a_news_pool`에는 저장하지 않습니다. 카드뉴스가 그 테이블을 통째로 읽기 때문입니다.
- GNews는 `GNEWS_API_KEY`가 있을 때만 씁니다. 무료 플랜은 비상업용이고 하루 100회, 12시간 지연입니다. 실행당 6회만 부르며
  제목·매체·주소만 남깁니다. 키는 GitHub Secrets에만 넣습니다.
- arXiv 피드는 주말과 휴일에 비고, 논문은 AI 자리에만 씁니다.
- 새 출처의 기사는 메일·웹페이지·팟캐스트 설명에 출처와 라이선스를 표시합니다(`src/utils/credits.js`).

## 대본

`BRIEFING_TARGET_SECONDS`(DB `briefing_target_secs`가 우선)를 목표 길이로 씁니다. 구글 뉴스 기사는 대개 제목뿐이라 길이를
채우는 동안 **제목에 없는 내용이 대본에 섞일 수 있습니다.** 받은 자료만 말하게 하면 63초로 짧아져(2026-12-30) 되돌렸습니다.
자료에 없는 숫자가 대본에 있으면 막지는 않고 로그와 선정 리포트에 표시합니다.

## 실패했을 때

실패 알림은 `EMAIL_FROM` 주소로 갑니다.

- **대본 저장 실패:** MD를 쓰지 않고 알림을 보내며 Actions 실행이 실패로 남습니다. 다음 실행이 다시 시도합니다.
- **GPU·메모리 부족:** VibeVoice는 약 13GB를 씁니다. GPU를 쓰는 앱(예: 켜 둔 ELDO)이 있으면 10분 기다린 뒤
  그 회차를 건너뛰고, 어떤 앱 때문인지 알립니다. 지금 상태는 `node src/local/tts-worker.js --check-gpu`로 봅니다.
- **음성 생성 타임아웃:** 끝난 문단은 `.tts-segments/`(git 제외)에 남아 다음 회차가 나머지만 만듭니다. 대본·보이스·모델·
  합성 설정이 모두 같을 때만 재사용하고, 음성 등록이 끝나거나 3일이 지나면 지웁니다.
- **메일만 실패:** `.pending-mail.json`(git 제외)에 남겨 두고 다음 회차에 메일만 다시 보냅니다(3일까지).
- **맥미니가 꺼짐:** 그동안은 음성도 메일도 없습니다. 08:45 이후의 발송 확인이 알리고, 켜지면 최근 3일치를 따라잡습니다.
- **맥미니를 오래 못 쓸 때:** 저장소 Variables에 `SKIP_AUDIO=false`를 넣으면 Actions가 Gemini TTS로 음성과 메일까지 처리합니다.

## 설치

Node.js 20 이상이 필요합니다.

```bash
npm install
cp .env.example .env
npm test
```

### Supabase

`supabase/migrations/`의 SQL을 번호 순서대로 실행하고, `ai-briefing-audio` 버킷을 **Public**으로 만듭니다.
음성 주소를 영구 공개 URL로 쓰기 때문입니다.

### GitHub Actions

Secrets: `NEWS_API_KEY`, `GEMINI_API_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `SMTP_USER`,
`SMTP_PASS`(Gmail 앱 비밀번호), `EMAIL_FROM`. `GNEWS_API_KEY`는 선택입니다. `OPENAI_API_KEY`는 `LLM_PROVIDER=openai`일 때만 필요합니다.
나머지 설정은 Variables로 바꿀 수 있고, 기본값은 `daily-briefing.yml`에 있습니다.

### 맥미니

`.env`에 Supabase·SMTP 값과 `VIBEVOICE_PYTHON`, `VIBEVOICE_MODEL`, `VIBEVOICE_VOICES_DIR`를 넣고
crontab에 등록합니다. `<repo>`와 `<log>`는 실제 경로로 바꿉니다.

```cron
0  *    * * *  cd "<repo>" && git pull origin main >> <log>/gitpull-ai-brief.log 2>&1
0  4    * * *  cd "<repo>" && /opt/homebrew/bin/node src/local/check-and-retrigger.js >> <log>/tts-worker.log 2>&1
20 4    * * *  cd "<repo>" && /opt/homebrew/bin/node src/local/tts-worker.js >> <log>/tts-worker.log 2>&1
0  5    * * *  cd "<repo>" && /opt/homebrew/bin/node src/local/tts-worker.js >> <log>/tts-worker.log 2>&1
0  8    * * *  cd "<repo>" && /opt/homebrew/bin/node src/local/tts-worker.js >> <log>/tts-worker.log 2>&1
20 3    * * 0  cd "<repo>" && /opt/homebrew/bin/node src/local/prune-audio.js >> <log>/prune-audio.log 2>&1
```

코드는 매시간 `git pull`로 맞춰지지만 패키지는 그렇지 않습니다. `package-lock.json`이 바뀌면 맥미니에서 `npm ci`를 실행합니다.

### Vercel

저장소를 연결하고 `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`를 넣습니다. 페이지는 DB를 직접 읽으므로
`briefings/`만 바뀐 커밋은 배포하지 않습니다(`vercel.json`의 `ignoreCommand`).

## 직접 실행

```bash
node src/index.js                                # 로컬 서버 (http://localhost:3000)
node src/pipeline/runner.js --dry-run            # 기사 선정까지만
node src/pipeline/check-delivery.js --dry-run    # 오늘 회차 상태만 출력
node src/local/tts-worker.js --check-gpu         # GPU·메모리 측정만
```

`tts-worker.js --dry-run`은 업로드와 메일만 생략하고 음성은 실제로 만듭니다.

## 공개 API

모두 인증 없는 읽기 전용입니다. 사용자 설정(키워드, 예약 시각, 받는 주소)은 맥미니 대시보드(99_open-board)에서 바꿉니다.

| Path | 설명 |
|------|------|
| `/api/meta` | 피드 주소, 회차 수 |
| `/api/history` | 음성이 있는 최근 30회 |
| `/api/feed/<userId>.xml` | 팟캐스트 RSS |
| `/health`, `/api/health` | 상태 확인 |

## 구조

```
config/index.js            설정 로더
src/index.js               HTTP 서버 (Vercel)
src/api/                   공개 API, 사용자 조회
src/collector/             뉴스 수집, 기사 선정
src/pipeline/runner.js     대본 파이프라인 (Actions)
src/pipeline/check-delivery.js   오전 발송 확인 (Actions)
src/local/                 맥미니 작업 (재트리거, TTS 워커, 메일 재시도, 음성 정리)
src/providers/             LLM, TTS, 저장소, 메일, DB
scripts/vibevoice_relay.py VibeVoice 실행
test/                      node --test (가짜 서버 사용, 실제 DB·메일 접근 없음)
briefings/                 날짜별 대본과 선정 리포트(_reports/)
```
