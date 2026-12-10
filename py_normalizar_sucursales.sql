-- ─────────────────────────────────────────────────────────────────────────────
-- Pedidos Ya · Normalizar nombres de local (sucursal) en los datos históricos.
-- Unifica variantes que solo difieren en mayúsculas/espacios
-- (ej. "CRAFT Plaza San Martin" y "Craft Plaza San Martin" → "Craft Plaza San Martin"),
-- igual que hace la app con canonLocal(): recorta, colapsa espacios y pasa a
-- Title Case (conservando acentos: "CAFÉ" → "Café").
--
-- Es idempotente y solo toca las filas que cambian.
-- 1) Corré primero la VISTA PREVIA para ver qué se va a modificar.
-- 2) Si estás conforme, corré el bloque de UPDATES.
-- ─────────────────────────────────────────────────────────────────────────────

-- Expresión de normalización usada en todo el script:
--   initcap( btrim( regexp_replace(sucursal, '\s+', ' ', 'g') ) )

-- ── 1) VISTA PREVIA (no modifica nada): qué nombres cambiarían, por tabla ──
with norm as (
  select 'py_comercial_dia'     as tabla, sucursal from public.py_comercial_dia
  union all select 'py_comercial_periodo', sucursal from public.py_comercial_periodo
  union all select 'py_operativo_periodo', sucursal from public.py_operativo_periodo
  union all select 'py_ads_dia',           sucursal from public.py_ads_dia
  union all select 'py_conectividad_dia',  sucursal from public.py_conectividad_dia
  union all select 'py_prep_dia',          sucursal from public.py_prep_dia
  union all select 'py_reclamos',          sucursal from public.py_reclamos
  union all select 'py_performance',       sucursal from public.py_performance
)
select tabla,
       sucursal                                                      as actual,
       initcap(btrim(regexp_replace(sucursal, '\s+', ' ', 'g')))     as normalizado,
       count(*)                                                      as filas
from norm
where sucursal is distinct from initcap(btrim(regexp_replace(sucursal, '\s+', ' ', 'g')))
group by tabla, sucursal, normalizado
order by tabla, actual;


-- ── 2) UPDATES (ejecutar cuando estés conforme con la vista previa) ──
update public.py_comercial_dia     set sucursal = initcap(btrim(regexp_replace(sucursal, '\s+', ' ', 'g')))
  where sucursal is distinct from initcap(btrim(regexp_replace(sucursal, '\s+', ' ', 'g')));

update public.py_comercial_periodo set sucursal = initcap(btrim(regexp_replace(sucursal, '\s+', ' ', 'g')))
  where sucursal is distinct from initcap(btrim(regexp_replace(sucursal, '\s+', ' ', 'g')));

update public.py_operativo_periodo set sucursal = initcap(btrim(regexp_replace(sucursal, '\s+', ' ', 'g')))
  where sucursal is distinct from initcap(btrim(regexp_replace(sucursal, '\s+', ' ', 'g')));

update public.py_ads_dia           set sucursal = initcap(btrim(regexp_replace(sucursal, '\s+', ' ', 'g')))
  where sucursal is distinct from initcap(btrim(regexp_replace(sucursal, '\s+', ' ', 'g')));

update public.py_conectividad_dia  set sucursal = initcap(btrim(regexp_replace(sucursal, '\s+', ' ', 'g')))
  where sucursal is distinct from initcap(btrim(regexp_replace(sucursal, '\s+', ' ', 'g')));

update public.py_prep_dia          set sucursal = initcap(btrim(regexp_replace(sucursal, '\s+', ' ', 'g')))
  where sucursal is distinct from initcap(btrim(regexp_replace(sucursal, '\s+', ' ', 'g')));

update public.py_reclamos          set sucursal = initcap(btrim(regexp_replace(sucursal, '\s+', ' ', 'g')))
  where sucursal is distinct from initcap(btrim(regexp_replace(sucursal, '\s+', ' ', 'g')));

update public.py_performance       set sucursal = initcap(btrim(regexp_replace(sucursal, '\s+', ' ', 'g')))
  where sucursal is distinct from initcap(btrim(regexp_replace(sucursal, '\s+', ' ', 'g')));
