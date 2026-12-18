-- ─────────────────────────────────────────────────────────────────────────────
-- Roles que COMPARTEN check-list (ej. el cajero reemplaza al encargado).
-- Si un rol del grupo completa una tarea, cuenta como hecha para todos los roles
-- del grupo en la MISMA sucursal (mismo tipo/turno/pregunta): no figura pendiente
-- ni dispara el mail de vencido al otro rol.
-- ─────────────────────────────────────────────────────────────────────────────

create table if not exists public.checklist_role_links (
  grupo text not null default 'operativos',
  role  text not null,
  primary key (grupo, role)
);

alter table public.checklist_role_links enable row level security;
drop policy if exists "all" on public.checklist_role_links;
create policy "all" on public.checklist_role_links for all to anon, authenticated using (true) with check (true);
grant all on public.checklist_role_links to anon, authenticated;

-- Seed: cajero + encargados de sucursal comparten check-list.
-- (Podés ajustarlo después desde la app, en Check-List → Creados.)
insert into public.checklist_role_links (grupo, role)
select 'operativos', id from public.roles_config
where id = 'cajero_sucursal' or (id ~ '^encargado_' and id <> 'encargado_deposito')
on conflict do nothing;

notify pgrst, 'reload schema';
