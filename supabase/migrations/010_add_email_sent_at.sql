-- supabase/migrations/010_add_email_sent_at.sql
-- 브리핑 메일 발송 여부를 기록해, 음성 업로드 후 메일이 실패한 회차를 맥미니 워커가 다시 보낼 수 있게 한다.
-- 이 마이그레이션 전에도 코드는 동작한다(열이 없으면 재시도만 건너뜀).

alter table a_briefing_logs
  add column if not exists email_sent_at timestamptz;

-- 이미 음성이 있는 기존 행은 발송된 것으로 본다.
-- 이걸 빼면 적용 직후 워커가 최근 3일 치 메일을 다시 보낸다.
update a_briefing_logs
set email_sent_at = created_at
where audio_url is not null
  and email_sent_at is null;
