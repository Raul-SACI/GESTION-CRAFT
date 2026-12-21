-- Comentarios / aclaraciones por tarea en el Check-List.
-- El comentario se guarda en la misma fila de la marca diaria (tarea + sucursal + fecha),
-- sin afectar el estado de completado. Ejecutar una sola vez en el SQL Editor de Supabase.

alter table public.checklist_marks
  add column if not exists comentario text;

notify pgrst, 'reload schema';
