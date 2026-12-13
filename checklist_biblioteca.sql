-- ─────────────────────────────────────────────────────────────────────────────
-- Check-List · Repositorio (biblioteca) de preguntas por TIPO de check-list.
-- Las preguntas nacen acá; en "Armar" se eligen y se asignan a roles/días/turno.
-- Correr una vez en Supabase. Idempotente.
-- ─────────────────────────────────────────────────────────────────────────────

create table if not exists public.checklist_biblioteca (
  id         bigserial primary key,
  categoria  text not null default 'General',
  task       text not null,
  orden      integer not null default 0,
  created_at timestamptz default now(),
  unique (categoria, task)
);
alter table public.checklist_biblioteca enable row level security;
drop policy if exists checklist_biblioteca_all on public.checklist_biblioteca;
create policy checklist_biblioteca_all on public.checklist_biblioteca for all to anon, authenticated using (true) with check (true);
grant all on public.checklist_biblioteca to anon, authenticated;
grant usage, select on sequence public.checklist_biblioteca_id_seq to anon, authenticated;

-- Migración: cargar al repositorio todas las preguntas que ya existen en las tareas,
-- únicas por (tipo, pregunta). Así quedan elegibles desde "Armar".
insert into public.checklist_biblioteca (categoria, task, orden)
select q.categoria, q.task, row_number() over (partition by q.categoria order by q.task)
from (
  select coalesce(categoria, 'General') as categoria, task
  from public.checklist_tasks
  group by coalesce(categoria, 'General'), task
) q
on conflict (categoria, task) do nothing;

notify pgrst, 'reload schema';
