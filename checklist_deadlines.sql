-- ─────────────────────────────────────────────────────────────────────────────
-- Check-List · Horas tope (deadlines) por tipo de check-list y turno.
-- Pasada la hora, el operativo no puede completar y la app lo muestra "vencido".
-- Se edita desde la pestaña "Creados". Correr una vez en Supabase. Idempotente.
-- ─────────────────────────────────────────────────────────────────────────────

create table if not exists public.checklist_deadlines (
  id         bigserial primary key,
  categoria  text not null,
  turno      text not null default '',   -- 'Mañana' | 'Tarde' | '' (aplica a todos)
  deadline   text not null,              -- 'HH:MM'
  updated_at timestamptz default now(),
  unique (categoria, turno)
);
alter table public.checklist_deadlines enable row level security;
drop policy if exists checklist_deadlines_all on public.checklist_deadlines;
create policy checklist_deadlines_all on public.checklist_deadlines
  for all to anon, authenticated using (true) with check (true);
grant all on public.checklist_deadlines to anon, authenticated;
grant usage, select on sequence public.checklist_deadlines_id_seq to anon, authenticated;

notify pgrst, 'reload schema';
