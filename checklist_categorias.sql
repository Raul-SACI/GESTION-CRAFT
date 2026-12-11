-- ─────────────────────────────────────────────────────────────────────────────
-- Check-List · Categorías / tipos de check-list (Apertura, Limpieza, Cierre…).
-- Cada tarea pertenece a una categoría (además de su rol y turno).
-- Correr una vez en Supabase. Idempotente.
-- ─────────────────────────────────────────────────────────────────────────────

-- Categoría en cada tarea (texto; por defecto 'General').
alter table public.checklist_tasks add column if not exists categoria text not null default 'General';

-- Lista administrada de categorías (la que se ofrece en el armador).
create table if not exists public.checklist_categorias (
  id          bigserial primary key,
  name        text not null unique,
  sort_order  integer not null default 0,
  active      boolean not null default true,
  created_at  timestamptz default now()
);
alter table public.checklist_categorias enable row level security;
drop policy if exists checklist_categorias_all on public.checklist_categorias;
create policy checklist_categorias_all on public.checklist_categorias for all to anon, authenticated using (true) with check (true);
grant all on public.checklist_categorias to anon, authenticated;
grant usage, select on sequence public.checklist_categorias_id_seq to anon, authenticated;

-- Categorías iniciales (podés agregar/editar más desde la app o acá).
insert into public.checklist_categorias (name, sort_order) values
  ('Apertura', 1), ('Limpieza', 2), ('Cierre', 3), ('Mantenimiento', 4), ('General', 99)
on conflict (name) do nothing;

notify pgrst, 'reload schema';
