-- ============================================================================
-- FIX RLS · pantalla "Ahorros" (correr si ya creaste las tablas y da el error
-- "new row violates row-level security policy").
-- ============================================================================
alter table public.compras_ahorro_config      enable row level security;
alter table public.compras_ahorro_liquidacion enable row level security;

drop policy if exists "compras_ahorro_config_all"      on public.compras_ahorro_config;
drop policy if exists "compras_ahorro_liquidacion_all" on public.compras_ahorro_liquidacion;

create policy "compras_ahorro_config_all"      on public.compras_ahorro_config      for all using (true) with check (true);
create policy "compras_ahorro_liquidacion_all" on public.compras_ahorro_liquidacion for all using (true) with check (true);

notify pgrst, 'reload schema';
