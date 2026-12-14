-- ─────────────────────────────────────────────────────────────────────────────
-- Check-List de Encargado de Depósito (Almacen y Producción).
-- Crea el tipo "Depósito", carga las preguntas al banco (Biblioteca) y deja
-- armado el check-list diario (turno mañana) para el rol Encargado de Depósito,
-- atado SOLO a la sucursal Almacen y Producción.
-- Resuelve rol y sucursal por nombre. Idempotente. Correr una vez en Supabase.
-- ─────────────────────────────────────────────────────────────────────────────

-- Verificación previa (debe devolver valores no nulos):
--   select
--     (select id from public.roles_config where name ilike '%encargado%dep%' order by length(name) limit 1) as role_id,
--     (select id::text from public.branches where name ilike '%almacen%' order by length(name) limit 1) as branch_id,
--     (select name from public.branches where name ilike '%almacen%' order by length(name) limit 1) as branch_name;

-- 1) Tipo "Depósito" (si no existe) + que avise al líder
insert into public.checklist_categorias (name, sort_order, active, notify_on_complete)
select 'Apertura Depósito', coalesce((select max(sort_order) from public.checklist_categorias), 0) + 1, true, true
where not exists (select 1 from public.checklist_categorias where lower(name) = lower('Apertura Depósito'));
update public.checklist_categorias set active = true, notify_on_complete = true
where lower(name) = lower('Apertura Depósito');

-- 2) Preguntas al banco (Biblioteca), tipo "Depósito"
insert into public.checklist_biblioteca (categoria, task, orden)
select 'Apertura Depósito', q.task, q.ord from (values
  ('Todas las sucursales enviaron un pedido? Están impresos ya?', 1),
  ('Verificar funcionamiento de los equipos, para comenzar la jornada', 2),
  ('Registrar temperatura de todas las cámaras, heladeras y freezer y comunicar cualquier desvío', 3),
  ('Verificar que los productos estén correctamente almacenados, tapados y rotulados con fecha de elaboración y vencimiento', 4),
  ('Comprobar que no existen productos vencidos o en mal estado', 5),
  ('Verificar el stock de productos fundamentales para abastecer sucursales', 6),
  ('Informar inmediatamente los faltantes de mercadería al responsable correspondiente', 7)
) as q(task, ord)
on conflict (categoria, task) do nothing;

-- 3) Dejar el check-list ARMADO para Encargado de Depósito en Almacen y Producción
with
r as (select id as role from public.roles_config where name ilike '%encargado%dep%' order by length(name) limit 1),
b as (select id::text as branch_id from public.branches where name ilike '%almacen%' order by length(name) limit 1),
preg(task) as (values
  ('Todas las sucursales enviaron un pedido? Están impresos ya?'),
  ('Verificar funcionamiento de los equipos, para comenzar la jornada'),
  ('Registrar temperatura de todas las cámaras, heladeras y freezer y comunicar cualquier desvío'),
  ('Verificar que los productos estén correctamente almacenados, tapados y rotulados con fecha de elaboración y vencimiento'),
  ('Comprobar que no existen productos vencidos o en mal estado'),
  ('Verificar el stock de productos fundamentales para abastecer sucursales'),
  ('Informar inmediatamente los faltantes de mercadería al responsable correspondiente')
)
insert into public.checklist_tasks (id, role, branch_id, task, tipo, turno, time, categoria, weekday, created_by, created_at)
select gen_random_uuid()::text, r.role, b.branch_id, p.task, 'diaria', 'Mañana', '08:00', 'Apertura Depósito', wd.weekday, 'Carga inicial', now()
from r cross join b cross join preg p cross join generate_series(0,6) as wd(weekday)
where not exists (
  select 1 from public.checklist_tasks t
  where t.role = r.role and t.task = p.task and t.weekday = wd.weekday
    and coalesce(t.branch_id,'') = b.branch_id and coalesce(t.turno,'') = 'Mañana' and t.tipo = 'diaria'
);

-- 4) Hora tope 08:00 (vencido pasada esa hora; el aviso llega 20 min después)
insert into public.checklist_deadlines (categoria, turno, deadline)
values ('Apertura Depósito', 'Mañana', '08:00')
on conflict (categoria, turno) do update set deadline = excluded.deadline;

-- 5) Aviso al líder (Líder de Cocina y Depósito) cuando se complete o venza
delete from public.checklist_notify_rules
where operative_role = (select id from public.roles_config where name ilike '%encargado%dep%' order by length(name) limit 1);
insert into public.checklist_notify_rules (operative_role, emails, label)
select (select id from public.roles_config where name ilike '%encargado%dep%' order by length(name) limit 1),
       array['ruizgastonorlando@gmail.com'], 'Líder de Cocina y Depósito';

notify pgrst, 'reload schema';
