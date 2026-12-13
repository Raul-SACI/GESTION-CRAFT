-- ─────────────────────────────────────────────────────────────────────────────
-- Check-List · Soporte para avisos de VENCIDO (además de los de completado).
-- Agrega "kind" al registro de dedupe para que el aviso de "completado" y el de
-- "vencido" no se pisen entre sí. Correr una vez en Supabase. Idempotente.
-- (También re-deploy de la Edge Function notify-checklist con el nuevo index.ts.)
-- ─────────────────────────────────────────────────────────────────────────────

alter table public.checklist_notifications
  add column if not exists kind text not null default 'completed';

-- Rehacer la clave única para incluir kind.
alter table public.checklist_notifications
  drop constraint if exists checklist_notifications_branch_id_role_turno_categoria_fecha_key;

do $$ begin
  if not exists (
    select 1 from pg_constraint where conname = 'checklist_notifications_dedupe_key'
  ) then
    alter table public.checklist_notifications
      add constraint checklist_notifications_dedupe_key
      unique (branch_id, role, turno, categoria, fecha, kind);
  end if;
end $$;

notify pgrst, 'reload schema';
