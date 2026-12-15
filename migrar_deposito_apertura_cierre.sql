-- ─────────────────────────────────────────────────────────────────────────────
-- Separar el tipo "Depósito" en "Apertura Depósito" (turno Mañana, tope 08:00)
-- y "Cierre Depósito" (turno Tarde, tope 17:00).
-- Idempotente y robusto: sirva que hayas cargado el cierre o no. Correr una vez.
-- ─────────────────────────────────────────────────────────────────────────────

-- 1) Crear los dos tipos nuevos (si no existen), con aviso al líder
insert into public.checklist_categorias (name, sort_order, active, notify_on_complete)
select v.name, coalesce((select max(sort_order) from public.checklist_categorias), 0) + v.n, true, true
from (values ('Apertura Depósito', 1), ('Cierre Depósito', 2)) v(name, n)
where not exists (select 1 from public.checklist_categorias c where lower(c.name) = lower(v.name));
update public.checklist_categorias set active = true, notify_on_complete = true
where name in ('Apertura Depósito', 'Cierre Depósito');

-- 2) Biblioteca: mover las preguntas existentes de 'Depósito' al tipo que corresponde
update public.checklist_biblioteca set categoria = 'Apertura Depósito'
where categoria = 'Depósito' and task in (
  'Todas las sucursales enviaron un pedido? Están impresos ya?',
  'Verificar funcionamiento de los equipos, para comenzar la jornada',
  'Registrar temperatura de todas las cámaras, heladeras y freezer y comunicar cualquier desvío',
  'Verificar que los productos estén correctamente almacenados, tapados y rotulados con fecha de elaboración y vencimiento',
  'Comprobar que no existen productos vencidos o en mal estado',
  'Verificar el stock de productos fundamentales para abastecer sucursales',
  'Informar inmediatamente los faltantes de mercadería al responsable correspondiente'
);
update public.checklist_biblioteca set categoria = 'Cierre Depósito'
where categoria = 'Depósito' and task in (
  'Verificar que los pedidos de sucursales se enviaron correctamente',
  'Confirmar que no quedan pedidos pendientes de entrega',
  'Registrar faltantes o errores en remitos internos',
  'Dejar organizados los pedidos del día siguiente',
  'Verificar que exista stock mínimo de seguridad para abastecer urgencias de sucursales',
  'Registrar producción del día en el parte y enviar a administración',
  'Identificar productos próximos a vencer',
  'Verificar que no queden productos sin rotular o mal almacenados',
  'Registrar temperatura de cámaras, freezer y heladeras',
  'Verificar que todos los sectores queden limpios para el día siguiente',
  'Retirar residuos y dejar cestos limpios y vacíos',
  'Verificar que todos los equipos queden apagados'
);

-- 3) Check-lists armados: mover por turno (Mañana=apertura, Tarde=cierre)
update public.checklist_tasks set categoria = 'Apertura Depósito'
where categoria = 'Depósito' and coalesce(turno,'') = 'Mañana';
update public.checklist_tasks set categoria = 'Cierre Depósito'
where categoria = 'Depósito' and coalesce(turno,'') = 'Tarde';

-- 4) Horas tope: mover por turno
update public.checklist_deadlines set categoria = 'Apertura Depósito'
where categoria = 'Depósito' and coalesce(turno,'') = 'Mañana';
update public.checklist_deadlines set categoria = 'Cierre Depósito'
where categoria = 'Depósito' and coalesce(turno,'') = 'Tarde';

-- 5) Borrar el tipo viejo 'Depósito' (ya quedó vacío)
delete from public.checklist_categorias where name = 'Depósito';

-- 6) Asegurar que el CIERRE esté cargado bajo 'Cierre Depósito' (por si no lo corriste)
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

-- 7) Asegurar las horas tope
insert into public.checklist_deadlines (categoria, turno, deadline) values ('Apertura Depósito', 'Mañana', '08:00')
on conflict (categoria, turno) do update set deadline = excluded.deadline;
insert into public.checklist_deadlines (categoria, turno, deadline) values ('Cierre Depósito', 'Tarde', '17:00')
on conflict (categoria, turno) do update set deadline = excluded.deadline;

notify pgrst, 'reload schema';
