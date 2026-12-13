-- ─────────────────────────────────────────────────────────────────────────────
-- Fix de permisos (RLS/grants) del Check-List operativo.
-- Síntoma: el count en el SQL Editor (rol de servicio) ve las filas, pero la app
-- (anon key) recibe 0 → listados vacíos. Causa: checklist_tasks con RLS activo
-- sin política permisiva de lectura/escritura para anon/authenticated.
-- Correr una vez en Supabase. Idempotente.
-- ─────────────────────────────────────────────────────────────────────────────

alter table public.checklist_tasks enable row level security;
drop policy if exists checklist_tasks_all on public.checklist_tasks;
create policy checklist_tasks_all on public.checklist_tasks
  for all to anon, authenticated using (true) with check (true);
grant all on public.checklist_tasks to anon, authenticated;

alter table public.checklist_marks enable row level security;
drop policy if exists checklist_marks_all on public.checklist_marks;
create policy checklist_marks_all on public.checklist_marks
  for all to anon, authenticated using (true) with check (true);
grant all on public.checklist_marks to anon, authenticated;

notify pgrst, 'reload schema';
