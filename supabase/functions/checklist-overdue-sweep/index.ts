// Edge Function: checklist-overdue-sweep
// Barre los check-list del día y dispara DOS avisos al líder, SIN depender de que
// nadie abra la app:
//   1) "vencido": pasados N minutos de la hora tope sin completarse.
//   2) "completado": cuando el check-list queda sin pendientes (confiable, a prueba
//      de que se complete desde monitoreo o se cierre el navegador).
// Pensada para correr por cron (pg_cron) cada pocos minutos. Es idempotente:
// reusa notify-checklist, que deduplica (un solo mail por sucursal/rol/turno/tipo/fecha).
//
// No necesita secrets propios de Resend: delega el envío en notify-checklist.
// Usa los que Supabase ya inyecta: SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY.
//
// Parámetros opcionales (POST JSON): { grace_minutes?: number, tz?: string }
// Deploy:  supabase functions deploy checklist-overdue-sweep

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const SB_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SB_SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const SB_ANON = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const DEFAULT_TZ = "America/Argentina/Buenos_Aires";

const cors: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });
const norm = (s: string) => String(s ?? "").trim().toLowerCase();
const slug = (s: string) => norm(s).replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");

// Fecha/hora local (Argentina) a partir de "ahora", sin depender del TZ del server (UTC).
function localNow(tz: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(new Date());
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const y = Number(get("year")), m = Number(get("month")), d = Number(get("day"));
  const hh = Number(get("hour")), mm = Number(get("minute"));
  const ymd = `${get("year")}-${get("month")}-${get("day")}`;
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0..6 (dom..sáb)
  const minutesOfDay = hh * 60 + mm;
  return { ymd, weekday, minutesOfDay };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    let body: any = {};
    try { body = await req.json(); } catch { /* sin body */ }
    const graceMin = Number.isFinite(Number(body?.grace_minutes)) ? Number(body.grace_minutes) : 20;
    const tz = String(body?.tz || DEFAULT_TZ);
    const { ymd, weekday, minutesOfDay } = localNow(tz);

    const sb = createClient(SB_URL, SB_SERVICE);

    // Cargar todo lo necesario (service role; ignora RLS).
    const [{ data: deadlines }, { data: cats }, { data: brs }, { data: excl }, { data: links }] = await Promise.all([
      sb.from("checklist_deadlines").select("categoria, turno, deadline").limit(5000),
      sb.from("checklist_categorias").select("name, notify_on_complete").limit(5000),
      sb.from("branches").select("id, name").limit(5000),
      sb.from("checklist_role_branch_excludes").select("role, branch_id").limit(20000),
      sb.from("checklist_role_links").select("grupo, role").limit(5000),
    ]);
    if (!deadlines || deadlines.length === 0) return json({ ok: true, enviados: 0, motivo: "sin_deadlines" });

    const catNotify = new Map<string, boolean>();
    (cats ?? []).forEach((c: any) => catNotify.set(norm(c.name), c.notify_on_complete === true));
    const branches = (brs ?? []).filter((b: any) => b && b.id);
    // Exclusiones rol → sucursal (el rol no opera en esa sucursal).
    const excluidos = new Set((excl ?? []).map((e: any) => `${e.role}|${e.branch_id}`));
    // Grupos de roles que COMPARTEN check-list: si uno completa, cuenta para todos.
    const grupoDe = new Map<string, string>();
    (links ?? []).forEach((l: any) => grupoDe.set(l.role, l.grupo));
    const grupo = (role: string) => grupoDe.get(role) || role;

    // Tareas diarias de HOY (del día de la semana local).
    const { data: tareasHoy } = await sb.from("checklist_tasks")
      .select("id, role, branch_id, task, turno, categoria, weekday").eq("weekday", weekday).limit(20000);
    if (!tareasHoy || tareasHoy.length === 0) return json({ ok: true, enviados: 0, motivo: "sin_tareas_hoy" });

    // Marcas de hoy (para saber qué está hecho, en qué sucursal, y con qué comentario).
    const { data: marcasHoy } = await sb.from("checklist_marks")
      .select("task_id, branch_id, done, comentario").eq("date", ymd).limit(50000);
    const doneSet = new Set((marcasHoy ?? []).filter((m: any) => m.done).map((m: any) => `${m.task_id}|${m.branch_id}`));
    // Comentario/aclaración cargado por el operativo, por tarea+sucursal.
    const comentarioDe = new Map<string, string>();
    (marcasHoy ?? []).forEach((m: any) => { if (m.comentario) comentarioDe.set(`${m.task_id}|${m.branch_id}`, String(m.comentario)); });
    const notaDe = (taskId: string, branchId: string) => comentarioDe.get(`${taskId}|${branchId}`) || comentarioDe.get(`${taskId}|all`) || "";
    // "Hecho" lógico compartido entre roles del mismo grupo (misma sucursal/tipo/turno/pregunta).
    const tareaById = new Map((tareasHoy as any[]).map((t) => [t.id, t]));
    const doneLogico = new Set<string>();
    (marcasHoy ?? []).forEach((m: any) => {
      if (!m.done) return;
      const t = tareaById.get(m.task_id);
      if (!t) return;
      doneLogico.add(`${grupo(t.role)}|${m.branch_id}|${norm(t.categoria || "General")}|${t.turno || ""}|${norm(t.task)}`);
    });

    const notifyUrl = `${SB_URL}/functions/v1/notify-checklist`;
    const enviar = async (payload: Record<string, unknown>) => {
      try {
        const r = await fetch(notifyUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Authorization": `Bearer ${SB_ANON}`, "apikey": SB_ANON },
          body: JSON.stringify(payload),
        });
        return await r.json().catch(() => ({}));
      } catch (e) { return { error: String(e) }; }
    };

    let enviados = 0;
    const detalle: any[] = [];

    for (const dl of deadlines as any[]) {
      const catKey = norm(dl.categoria);
      const dlTurno = String(dl.turno || "");
      const tope = String(dl.deadline || "");
      const mt = /^(\d{1,2}):(\d{2})$/.exec(tope);
      if (!mt) continue;
      const topeMin = Number(mt[1]) * 60 + Number(mt[2]);
      // ¿Ya pasaron los minutos de gracia desde la hora tope (en hora local)?
      if (minutesOfDay < topeMin + graceMin) continue;
      // El tipo debe tener el aviso activado.
      if (!catNotify.get(catKey)) continue;

      // Tareas de este (categoría, turno) hoy.
      const delGrupo = (tareasHoy as any[]).filter((t) =>
        norm(t.categoria || "General") === catKey &&
        (dlTurno ? (String(t.turno || "") === dlTurno) : true));
      if (delGrupo.length === 0) continue;

      // Por rol.
      const roles = Array.from(new Set(delGrupo.map((t) => t.role)));
      for (const role of roles) {
        const tareasRol = delGrupo.filter((t) => t.role === role);
        // Sucursales candidatas: si el nombre del rol nombra una sucursal, sólo esa; si no, todas.
        const roleSlug = slug(role);
        const matching = branches.filter((b: any) =>
          (b.name && roleSlug.includes(slug(b.name))) || (b.id && roleSlug.includes(slug(b.id))));
        const candidatas = matching.length > 0 ? matching : branches;

        for (const b of candidatas) {
          if (excluidos.has(`${role}|${b.id}`)) continue; // el rol no opera en esta sucursal
          const aplican = tareasRol.filter((t) => !t.branch_id || t.branch_id === "all" || t.branch_id === b.id);
          if (aplican.length === 0) continue;
          const pendientes = aplican.filter((t) =>
            !doneSet.has(`${t.id}|${b.id}`) && !doneSet.has(`${t.id}|all`) &&
            !doneLogico.has(`${grupo(t.role)}|${b.id}|${norm(t.categoria || "General")}|${t.turno || ""}|${norm(t.task)}`));
          if (pendientes.length === 0) continue; // se completó a tiempo (por este rol o uno del grupo)

          const res = await enviar({
            kind: "overdue",
            role,
            role_label: role,
            turno: dlTurno,
            categoria: dl.categoria,
            fecha: ymd,
            branch_id: b.id,
            branch_name: b.name || b.id,
            deadline: tope,
            tasks: pendientes.map((t) => ({ task: t.task, nota: notaDe(t.id, b.id) })),
          });
          if (res?.sent) enviados++;
          detalle.push({ branch: b.name || b.id, role, categoria: dl.categoria, turno: dlTurno, res });
        }
      }
    }

    // ── Segundo pase: avisos de COMPLETADO (server-side, confiable) ──
    // Inverso del "vencido": cuando un check-list que avisa queda SIN pendientes,
    // manda el aviso de completado — sin depender del navegador del operativo ni de
    // que se tilde parado en la sucursal. No depende de la hora tope (puede completarse
    // antes o después). notify-checklist deduplica, así que no se pisa con el que manda
    // la app ni se repite entre corridas del cron.
    let completados = 0;
    // Agrupar las tareas de hoy por (categoría, turno), solo de los tipos que avisan.
    const gruposCT = new Map<string, any[]>();
    for (const t of tareasHoy as any[]) {
      const catKey = norm(t.categoria || "General");
      if (!catNotify.get(catKey)) continue; // solo tipos con aviso activado
      const key = `${catKey}|${t.turno || ""}`;
      if (!gruposCT.has(key)) gruposCT.set(key, []);
      gruposCT.get(key)!.push(t);
    }
    for (const [, tasks] of gruposCT) {
      const catOrig = tasks[0].categoria || "General";
      const turno = String(tasks[0].turno || "");
      const roles = Array.from(new Set(tasks.map((t) => t.role)));
      for (const role of roles) {
        const tareasRol = tasks.filter((t) => t.role === role);
        const roleSlug = slug(role);
        const matching = branches.filter((b: any) =>
          (b.name && roleSlug.includes(slug(b.name))) || (b.id && roleSlug.includes(slug(b.id))));
        const candidatas = matching.length > 0 ? matching : branches;
        for (const b of candidatas) {
          if (excluidos.has(`${role}|${b.id}`)) continue; // el rol no opera en esta sucursal
          const aplican = tareasRol.filter((t) => !t.branch_id || t.branch_id === "all" || t.branch_id === b.id);
          if (aplican.length === 0) continue;
          const pendientes = aplican.filter((t) =>
            !doneSet.has(`${t.id}|${b.id}`) && !doneSet.has(`${t.id}|all`) &&
            !doneLogico.has(`${grupo(t.role)}|${b.id}|${norm(t.categoria || "General")}|${t.turno || ""}|${norm(t.task)}`));
          if (pendientes.length > 0) continue; // todavía hay pendientes → no está completo
          // Check-list compartido entre roles (mismo grupo): avisar SOLO por el rol que
          // REALMENTE lo completó (tiene marcas propias), no por los que lo dan por hecho
          // vía el grupo. Así llega un único mail (el de quien lo llenó).
          const participo = aplican.some((t) => doneSet.has(`${t.id}|${b.id}`) || doneSet.has(`${t.id}|all`));
          if (!participo) continue;
          const res = await enviar({
            kind: "completed",
            role,
            role_label: role,
            turno,
            categoria: catOrig,
            fecha: ymd,
            branch_id: b.id,
            branch_name: b.name || b.id,
            tasks: aplican.map((t) => ({ task: t.task, nota: notaDe(t.id, b.id) })),
          });
          if (res?.sent) completados++;
          detalle.push({ branch: b.name || b.id, role, categoria: catOrig, turno, kind: "completed", res });
        }
      }
    }

    return json({ ok: true, fecha: ymd, weekday, minutesOfDay, grace: graceMin, enviados, completados, detalle });
  } catch (e) {
    return json({ error: String((e as Error)?.message ?? e) }, 500);
  }
});
