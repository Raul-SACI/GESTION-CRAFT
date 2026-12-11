-- ─────────────────────────────────────────────────────────────────────────────
-- Check-List · Aviso por mail al líder cuando un rol completa su check-list.
-- Correr una vez en Supabase. Idempotente.
-- ─────────────────────────────────────────────────────────────────────────────

-- 0) Flag por tarea: si está en true, al completar ese check-list se avisa al líder.
--    Se activa con el toggle "Avisar al líder por mail al completar" en el armador.
alter table public.checklist_tasks add column if not exists notify_on_complete boolean not null default false;

-- 1) Reglas: a qué mails avisar según el rol que completó el check-list.
--    operative_role = el rol que completa (tal como llega de la app, ej. 'encargado',
--    'cajero', 'jefe de cocina'). emails = destinatarios (los líderes). label = texto.
create table if not exists public.checklist_notify_rules (
  operative_role text primary key,
  emails         text[] not null default '{}',
  label          text,
  active         boolean not null default true,
  updated_at     timestamptz default now()
);
alter table public.checklist_notify_rules enable row level security;
drop policy if exists checklist_notify_rules_all on public.checklist_notify_rules;
create policy checklist_notify_rules_all on public.checklist_notify_rules for all to anon, authenticated using (true) with check (true);
grant all on public.checklist_notify_rules to anon, authenticated;

-- 2) Registro de avisos enviados, para NO mandar dos veces el mismo
--    (sucursal + rol + turno + categoría + fecha). La Edge Function inserta aquí.
--    categoria = tipo de check-list (Apertura, Limpieza, Cierre…). Así "Apertura"
--    y "Limpieza" se avisan por separado el mismo día/turno.
create table if not exists public.checklist_notifications (
  id         bigserial primary key,
  branch_id  text not null,
  role       text not null,
  turno      text not null default '',
  categoria  text not null default '',
  fecha      date not null,
  to_emails  text[],
  sent_at    timestamptz default now(),
  unique (branch_id, role, turno, categoria, fecha)
);
-- Si la tabla ya existía sin categoría, agregarla y rehacer la clave única.
alter table public.checklist_notifications add column if not exists categoria text not null default '';
alter table public.checklist_notifications drop constraint if exists checklist_notifications_branch_id_role_turno_fecha_key;
do $$ begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'checklist_notifications_branch_id_role_turno_categoria_fecha_key'
  ) then
    alter table public.checklist_notifications
      add constraint checklist_notifications_branch_id_role_turno_categoria_fecha_key
      unique (branch_id, role, turno, categoria, fecha);
  end if;
end $$;
alter table public.checklist_notifications enable row level security;
drop policy if exists checklist_notifications_all on public.checklist_notifications;
create policy checklist_notifications_all on public.checklist_notifications for all to anon, authenticated using (true) with check (true);
grant all on public.checklist_notifications to anon, authenticated;
grant usage, select on sequence public.checklist_notifications_id_seq to anon, authenticated;

-- 3) Cargá tus reglas (EDITÁ los mails y los nombres de rol según tu caso).
--    Si un rol no tiene regla (o active=false), no se manda nada para ese rol.
--    Ejemplos (reemplazá por los reales):
-- insert into public.checklist_notify_rules (operative_role, emails, label) values
--   ('encargado',     array['lider.encargados@craftclub.com.ar'], 'Líder de Encargados'),
--   ('cajero',        array['lider.encargados@craftclub.com.ar'], 'Líder de Encargados'),
--   ('jefe de cocina',array['lider.cocina@craftclub.com.ar'],     'Líder de Cocina')
-- on conflict (operative_role) do update
--   set emails = excluded.emails, label = excluded.label, active = true, updated_at = now();

notify pgrst, 'reload schema';
