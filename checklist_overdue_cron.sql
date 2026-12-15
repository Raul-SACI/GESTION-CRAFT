-- ─────────────────────────────────────────────────────────────────────────────
-- Check-List · Cron del aviso de VENCIDO (sin depender de que nadie abra la app).
-- Corre cada 5 min y llama a la Edge Function checklist-overdue-sweep, que detecta
-- los check-list vencidos (pasados 20 min de la hora tope) e incompletos y manda
-- el mail al líder (reusando notify-checklist, con dedupe server-side).
--
-- REQUISITOS previos:
--   1) Deployar la Edge Function checklist-overdue-sweep.
--   2) notify-checklist ya deployada y con RESEND_API_KEY configurado.
--   3) Reemplazar <TU_API_KEY> por tu key pública de Supabase (Settings → API):
--      sirve la "anon public" (eyJ...) o la nueva "publishable" (sb_publishable_...).
--
-- OJO (error 401 "Invalid JWT"): si el cron queda con el placeholder sin reemplazar,
-- cada llamada devuelve 401 y el aviso NO se manda solo (solo sale cuando alguien
-- abre la app). Verificar con:
--   select id, status_code, left(content::text,200), created
--   from net._http_response order by created desc limit 10;
-- Debe dar 200 con {"ok":true,...}. Si con la key correcta igual da 401, apagar
-- "Verify JWT" de la función (Edge Functions → checklist-overdue-sweep → Settings).
-- ─────────────────────────────────────────────────────────────────────────────

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Si ya existía una programación con este nombre, la quitamos antes de recrear.
select cron.unschedule('checklist-overdue-sweep')
where exists (select 1 from cron.job where jobname = 'checklist-overdue-sweep');

-- Programar el barrido cada 5 minutos.
select cron.schedule(
  'checklist-overdue-sweep',
  '*/5 * * * *',
  $$
  select net.http_post(
    url := 'https://wpalwhsroeitvrjvdpis.supabase.co/functions/v1/checklist-overdue-sweep',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer <TU_API_KEY>'
    ),
    body := '{"grace_minutes":20}'::jsonb
  );
  $$
);

-- Para verificar que quedó programado:
--   select jobid, jobname, schedule, active from cron.job where jobname = 'checklist-overdue-sweep';
-- Para ver las últimas corridas:
--   select * from cron.job_run_details where jobid = (select jobid from cron.job where jobname='checklist-overdue-sweep') order by start_time desc limit 10;
-- Para desactivar/quitar:
--   select cron.unschedule('checklist-overdue-sweep');
