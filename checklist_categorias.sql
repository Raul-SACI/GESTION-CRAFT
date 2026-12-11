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

-- Aviso por tipo de check-list: si está en true, al completar ese check-list
-- se avisa al líder correspondiente (según checklist_notify_rules). Es POR check-list,
-- no por tarea.
alter table public.checklist_categorias add column if not exists notify_on_complete boolean not null default false;

-- Categorías iniciales (podés agregar/editar más desde la app o acá).
insert into public.checklist_categorias (name, sort_order) values
  ('Apertura', 1), ('Limpieza', 2), ('Cierre', 3), ('Mantenimiento', 4), ('General', 99)
on conflict (name) do nothing;

-- Migración: si antes marcaste tareas con aviso, prender el aviso de ese tipo de
-- check-list (se excluye 'General' para no avisar de todo lo viejo por defecto).
update public.checklist_categorias c
set notify_on_complete = true
where c.name <> 'General'
  and exists (
    select 1 from public.checklist_tasks t
    where coalesce(t.categoria, 'General') = c.name and t.notify_on_complete = true
  );

notify pgrst, 'reload schema';
