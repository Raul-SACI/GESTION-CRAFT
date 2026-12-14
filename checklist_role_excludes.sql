-- ─────────────────────────────────────────────────────────────────────────────
-- Check-List · Exclusiones rol → sucursal.
-- Indica en qué sucursales NO opera un rol (ej. "jefe de cocina" NO en Almacen).
-- El barrido de vencidos y la app lo respetan: no se avisa por esas combinaciones.
-- Se edita desde la pestaña "Creados". Correr una vez en Supabase. Idempotente.
-- ─────────────────────────────────────────────────────────────────────────────

create table if not exists public.checklist_role_branch_excludes (
  id         bigserial primary key,
  role       text not null,
  branch_id  text not null,
  created_at timestamptz default now(),
  unique (role, branch_id)
);
alter table public.checklist_role_branch_excludes enable row level security;
drop policy if exists checklist_role_branch_excludes_all on public.checklist_role_branch_excludes;
create policy checklist_role_branch_excludes_all on public.checklist_role_branch_excludes
  for all to anon, authenticated using (true) with check (true);
grant all on public.checklist_role_branch_excludes to anon, authenticated;
grant usage, select on sequence public.checklist_role_branch_excludes_id_seq to anon, authenticated;

notify pgrst, 'reload schema';
