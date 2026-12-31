// Edge Function: notify-checklist
// Envía un mail al líder cuando un rol completa su check-list de un turno.
// La app la llama (fire-and-forget) desde ChecklistView al tildarse la última tarea.
//
// Secrets que necesita (Supabase → Edge Functions → notify-checklist → Secrets):
//   RESEND_API_KEY         (tu API key de Resend)
//   CHECKLIST_FROM_EMAIL   (opcional; ej. "CRAFT Avisos <avisos@craftclub.com.ar>")
// SUPABASE_URL y SUPABASE_SERVICE_ROLE_KEY ya los inyecta Supabase.
//
// Deploy (con Supabase CLI):  supabase functions deploy notify-checklist
//   y luego:  supabase secrets set RESEND_API_KEY=... CHECKLIST_FROM_EMAIL="CRAFT Avisos <avisos@craftclub.com.ar>"

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const FROM_EMAIL = Deno.env.get("CHECKLIST_FROM_EMAIL") ?? "CRAFT Avisos <avisos@craftclub.com.ar>";
const SB_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SB_SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

const cors: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });
const norm = (s: string) => String(s ?? "").trim().toLowerCase();
const esc = (s: string) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string));

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  try {
    const body = await req.json();
    const kind = norm(body.kind) === "overdue" ? "overdue" : "completed";
    const role = String(body.role ?? "");
    const roleLabel = String(body.role_label ?? role);
    const turno = String(body.turno ?? "");
    const categoria = String(body.categoria ?? "");
    const fecha = String(body.fecha ?? "");
    const branchId = String(body.branch_id ?? "");
    const branchName = String(body.branch_name ?? branchId);
    const by = String(body.by ?? "");
    const completedAt = String(body.completed_at ?? "");
    const deadline = String(body.deadline ?? "");
    // tasks puede venir como strings o como { task, nota } (nota = comentario del operativo).
    const items: { task: string; nota: string }[] = (Array.isArray(body.tasks) ? body.tasks : [])
      .map((t: any) => typeof t === "string" ? { task: t, nota: "" } : { task: String(t?.task ?? ""), nota: String(t?.nota ?? "") });
    if (!role || !fecha || !branchId) return json({ error: "faltan_datos" }, 400);

    const sb = createClient(SB_URL, SB_SERVICE);

    // 1) Dedupe: reservar el aviso (uno por sucursal+rol+turno+categoría+fecha+tipo de aviso).
    //    Así el aviso de "completado" y el de "vencido" no se pisan entre sí.
    const { error: insErr } = await sb.from("checklist_notifications")
      .insert({ branch_id: branchId, role, turno, categoria, fecha, kind });
    if (insErr) {
      if ((insErr as { code?: string }).code === "23505") return json({ skipped: "ya_enviado" });
      return json({ error: insErr.message }, 500);
    }
    const liberar = () => sb.from("checklist_notifications")
      .delete().eq("branch_id", branchId).eq("role", role).eq("turno", turno).eq("categoria", categoria).eq("fecha", fecha).eq("kind", kind);

    // 2) Resolver destinatarios según la regla del rol (match por operative_role o label).
    const { data: rules } = await sb.from("checklist_notify_rules").select("operative_role, emails, label, active");
    const rule = (rules ?? []).find((r: { operative_role: string; label?: string; active?: boolean }) =>
      r.active !== false && (norm(r.operative_role) === norm(role) || norm(r.operative_role) === norm(roleLabel)
        || norm(r.label ?? "") === norm(roleLabel)));
    const emails: string[] = (rule?.emails ?? []).map((e: string) => String(e).trim()).filter(Boolean);
    if (emails.length === 0) { await liberar(); return json({ skipped: "sin_destinatarios" }); }

    // 3) Armar y enviar el mail con Resend.
    const fechaTxt = fecha.split("-").reverse().join("/");
    const catName = categoria && categoria !== "General" ? categoria : "";
    const catTxt = catName ? `Check-List de ${catName}` : "";
    const turnoTxt = turno === "Mañana" ? "turno mañana" : turno === "Tarde" ? "turno tarde" : (turno || "");
    const quemsg = catTxt || (turno === "Mañana" ? "apertura (turno mañana)" : turno === "Tarde" ? "cierre (turno tarde)" : "check-list");

    let subject: string;
    let html: string;
    if (kind === "overdue") {
      // ── Aviso de VENCIDO ──
      subject = catTxt
        ? `⚠️ ${branchName} · ${roleLabel} NO completó a tiempo el ${catTxt}${turnoTxt ? ` (${turnoTxt})` : ""}`
        : `⚠️ ${branchName} · ${roleLabel} NO completó a tiempo el ${quemsg}`;
      const lista = items.length ? `<p style="margin:14px 0 4px;color:#555;font-size:13px">Tareas pendientes al vencer:</p><ul style="margin:0;padding-left:18px;color:#333;font-size:13px">${items.map((it) => `<li>${esc(it.task)}${it.nota ? ` — <i style="color:#666">${esc(it.nota)}</i>` : ""}</li>`).join("")}</ul>` : "";
      html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto">
        <div style="background:#b91c1c;color:#fff;padding:16px 20px;border-radius:10px 10px 0 0">
          <div style="font-size:12px;letter-spacing:2px;text-transform:uppercase;opacity:.85">CRAFT · Check-List</div>
          <div style="font-size:18px;font-weight:800;margin-top:4px">⚠️ Check-list vencido</div>
        </div>
        <div style="border:1px solid #eee;border-top:none;border-radius:0 0 10px 10px;padding:18px 20px;color:#222">
          <p style="margin:0 0 10px;font-size:14px">El <b>${esc(quemsg)}</b> de <b>${esc(branchName)}</b> <b style="color:#b91c1c">no se completó a tiempo</b>${deadline ? ` (hora tope ${esc(deadline)} hs)` : ""}.</p>
          <table style="font-size:13px;color:#333;border-collapse:collapse">
            <tr><td style="padding:2px 10px 2px 0;color:#888">Sucursal</td><td><b>${esc(branchName)}</b></td></tr>
            <tr><td style="padding:2px 10px 2px 0;color:#888">Rol</td><td><b>${esc(roleLabel)}</b></td></tr>
            ${catTxt ? `<tr><td style="padding:2px 10px 2px 0;color:#888">Check-List</td><td><b>${esc(catName)}</b></td></tr>` : ""}
            <tr><td style="padding:2px 10px 2px 0;color:#888">Turno</td><td>${esc(turno || "—")}</td></tr>
            ${deadline ? `<tr><td style="padding:2px 10px 2px 0;color:#888">Hora tope</td><td><b>${esc(deadline)} hs</b></td></tr>` : ""}
            <tr><td style="padding:2px 10px 2px 0;color:#888">Fecha</td><td>${esc(fechaTxt)}</td></tr>
          </table>
          ${lista}
          <p style="margin:16px 0 0;font-size:11px;color:#999">Aviso automático de GESTION CRAFT. Recibís este correo porque sos el responsable configurado para este check-list.</p>
        </div>
      </div>`;
    } else {
      // ── Aviso de COMPLETADO ──
      subject = catTxt
        ? `✅ ${branchName} · ${roleLabel} completó el ${catTxt}${turnoTxt ? ` (${turnoTxt})` : ""}`
        : `✅ ${branchName} · ${roleLabel} completó el ${quemsg}`;
      const lista = items.length ? `<p style="margin:14px 0 4px;color:#555;font-size:13px">Tareas completadas:</p><ul style="margin:0;padding-left:18px;color:#333;font-size:13px">${items.map((it) => `<li>${esc(it.task)}${it.nota ? ` — <i style="color:#666">${esc(it.nota)}</i>` : ""}</li>`).join("")}</ul>` : "";
      html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto">
        <div style="background:#e11d48;color:#fff;padding:16px 20px;border-radius:10px 10px 0 0">
          <div style="font-size:12px;letter-spacing:2px;text-transform:uppercase;opacity:.85">CRAFT · Check-List</div>
          <div style="font-size:18px;font-weight:800;margin-top:4px">✅ Check-list completado</div>
        </div>
        <div style="border:1px solid #eee;border-top:none;border-radius:0 0 10px 10px;padding:18px 20px;color:#222">
          <p style="margin:0 0 10px;font-size:14px">El <b>${esc(quemsg)}</b> de <b>${esc(branchName)}</b> fue completado.</p>
          <table style="font-size:13px;color:#333;border-collapse:collapse">
            <tr><td style="padding:2px 10px 2px 0;color:#888">Sucursal</td><td><b>${esc(branchName)}</b></td></tr>
            <tr><td style="padding:2px 10px 2px 0;color:#888">Rol</td><td><b>${esc(roleLabel)}</b></td></tr>
            ${catTxt ? `<tr><td style="padding:2px 10px 2px 0;color:#888">Check-List</td><td><b>${esc(catName)}</b></td></tr>` : ""}
            <tr><td style="padding:2px 10px 2px 0;color:#888">Turno</td><td>${esc(turno || "—")}</td></tr>
            <tr><td style="padding:2px 10px 2px 0;color:#888">Fecha</td><td>${esc(fechaTxt)}${completedAt ? ` · ${esc(completedAt)} hs` : ""}</td></tr>
            ${by ? `<tr><td style="padding:2px 10px 2px 0;color:#888">Completado por</td><td>${esc(by)}</td></tr>` : ""}
          </table>
          ${lista}
          <p style="margin:16px 0 0;font-size:11px;color:#999">Aviso automático de GESTION CRAFT. Recibís este correo porque sos el responsable configurado para este check-list.</p>
        </div>
      </div>`;
    }

    const resp = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "Authorization": `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: FROM_EMAIL, to: emails, subject, html }),
    });
    if (!resp.ok) {
      const t = await resp.text();
      await liberar(); // liberar la reserva para permitir reintento
      return json({ error: "resend_error", detail: t }, 502);
    }
    await sb.from("checklist_notifications")
      .update({ to_emails: emails }).eq("branch_id", branchId).eq("role", role).eq("turno", turno).eq("categoria", categoria).eq("fecha", fecha).eq("kind", kind);
    return json({ sent: true, to: emails });
  } catch (e) {
    return json({ error: String((e as Error)?.message ?? e) }, 500);
  }
});
