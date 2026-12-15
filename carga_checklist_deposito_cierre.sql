-- ─────────────────────────────────────────────────────────────────────────────
-- Check-List de CIERRE de Encargado de Depósito (Almacen y Producción).
-- Carga las preguntas de cierre al banco (tipo "Depósito") y deja armado el
-- check-list diario turno Tarde para el rol Encargado de Depósito, atado SOLO
-- a la sucursal Almacen y Producción. Idempotente. Correr una vez en Supabase.
--
-- HORA TOPE DEL CIERRE: '17:00' (aparece en el paso 3 y en el paso 4)
-- por la hora que quieras. El aviso de vencido llega 20 min después.
-- ─────────────────────────────────────────────────────────────────────────────

-- 1) Asegurar el tipo "Depósito" (si no existe) + que avise
insert into public.checklist_categorias (name, sort_order, active, notify_on_complete)
select 'Cierre Depósito', coalesce((select max(sort_order) from public.checklist_categorias), 0) + 1, true, true
where not exists (select 1 from public.checklist_categorias where lower(name) = lower('Cierre Depósito'));

-- 2) Preguntas de cierre al banco (Biblioteca), tipo "Depósito"
insert into public.checklist_biblioteca (categoria, task, orden)
select 'Cierre Depósito', q.task, q.ord from (values
  ('Verificar que los pedidos de sucursales se enviaron correctamente', 101),
  ('Confirmar que no quedan pedidos pendientes de entrega', 102),
  ('Registrar faltantes o errores en remitos internos', 103),
  ('Dejar organizados los pedidos del día siguiente', 104),
  ('Verificar que exista stock mínimo de seguridad para abastecer urgencias de sucursales', 105),
  ('Registrar producción del día en el parte y enviar a administración', 106),
  ('Identificar productos próximos a vencer', 107),
  ('Verificar que no queden productos sin rotular o mal almacenados', 108),
  ('Registrar temperatura de cámaras, freezer y heladeras', 109),
  ('Verificar que todos los sectores queden limpios para el día siguiente', 110),
  ('Retirar residuos y dejar cestos limpios y vacíos', 111),
  ('Verificar que todos los equipos queden apagados', 112)
) as q(task, ord)
on conflict (categoria, task) do nothing;

-- 3) Dejar el check-list de CIERRE armado (turno Tarde)
with
r as (select id as role from public.roles_config where name ilike '%encargado%dep%' order by length(name) limit 1),
b as (select id::text as branch_id from public.branches where name ilike '%almacen%' order by length(name) limit 1),
preg(task) as (values
  ('Verificar que los pedidos de sucursales se enviaron correctamente'),
  ('Confirmar que no quedan pedidos pendientes de entrega'),
  ('Registrar faltantes o errores en remitos internos'),
  ('Dejar organizados los pedidos del día siguiente'),
  ('Verificar que exista stock mínimo de seguridad para abastecer urgencias de sucursales'),
  ('Registrar producción del día en el parte y enviar a administración'),
  ('Identificar productos próximos a vencer'),
  ('Verificar que no queden productos sin rotular o mal almacenados'),
  ('Registrar temperatura de cámaras, freezer y heladeras'),
  ('Verificar que todos los sectores queden limpios para el día siguiente'),
  ('Retirar residuos y dejar cestos limpios y vacíos'),
  ('Verificar que todos los equipos queden apagados')
)
insert into public.checklist_tasks (id, role, branch_id, task, tipo, turno, time, categoria, weekday, created_by, created_at)
select gen_random_uuid()::text, r.role, b.branch_id, p.task, 'diaria', 'Tarde', '17:00', 'Cierre Depósito', wd.weekday, 'Carga inicial', now()
from r cross join b cross join preg p cross join generate_series(0,6) as wd(weekday)
where not exists (
  select 1 from public.checklist_tasks t
  where t.role = r.role and t.task = p.task and t.weekday = wd.weekday
    and coalesce(t.branch_id,'') = b.branch_id and coalesce(t.turno,'') = 'Tarde' and t.tipo = 'diaria'
);

-- 4) Hora tope del cierre (turno Tarde)
insert into public.checklist_deadlines (categoria, turno, deadline)
values ('Cierre Depósito', 'Tarde', '17:00')
on conflict (categoria, turno) do update set deadline = excluded.deadline;

notify pgrst, 'reload schema';
