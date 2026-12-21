-- ============================================================================
-- Informes de Compras · Pantalla "Ahorros"
-- Configuración fija del variable del encargado de compras + liquidación por mes.
-- Ejecutar en el SQL Editor de Supabase.
-- ============================================================================

-- Configuración única (una sola fila, id = 1)
--  · pct_ahorro        = % que se paga sobre el ahorro total (insumos que BAJARON de precio)
--  · premio_mantenido  = monto fijo que se paga por cada insumo que MANTUVO su precio
create table if not exists public.compras_ahorro_config (
  id               int primary key default 1,
  pct_ahorro       numeric not null default 0,
  premio_mantenido numeric not null default 0,
  updated_at       timestamptz default now(),
  constraint compras_ahorro_config_singleton check (id = 1)
);

insert into public.compras_ahorro_config (id, pct_ahorro, premio_mantenido)
values (1, 0, 0)
on conflict (id) do nothing;

-- Liquidación guardada por mes evaluado (snapshot del variable de ese mes)
create table if not exists public.compras_ahorro_liquidacion (
  month                 text primary key,          -- mes evaluado 'YYYY-MM'
  prev_month            text,                       -- mes anterior comparado
  total_ahorro          numeric not null default 0,
  insumos_bajaron       int     not null default 0,
  insumos_mantuvieron   int     not null default 0,
  insumos_aumentaron    int     not null default 0,
  insumos_total         int     not null default 0,  -- total del maestro de insumos
  pct_ahorro            numeric not null default 0,
  premio_mantenido_unit numeric not null default 0,
  premio_ahorros        numeric not null default 0,
  premio_mantenidos     numeric not null default 0,
  variable_total        numeric not null default 0,
  liquidado_por         text,
  liquidado_at          timestamptz default now()
);

-- RLS permisivo (igual que el resto de las tablas del frontend) ----------------
alter table public.compras_ahorro_config      enable row level security;
alter table public.compras_ahorro_liquidacion enable row level security;

drop policy if exists "compras_ahorro_config_all"      on public.compras_ahorro_config;
drop policy if exists "compras_ahorro_liquidacion_all" on public.compras_ahorro_liquidacion;

create policy "compras_ahorro_config_all"      on public.compras_ahorro_config      for all using (true) with check (true);
create policy "compras_ahorro_liquidacion_all" on public.compras_ahorro_liquidacion for all using (true) with check (true);

notify pgrst, 'reload schema';
