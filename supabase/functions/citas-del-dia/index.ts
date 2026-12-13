// Citas del día para el reporte diario del manager.
//
//  action "list": trae EN VIVO del calendario del CRM todas las citas de una tienda para
//                 un día (no de la copia local, que se refresca cada 3 horas), con el nombre
//                 y teléfono del cliente y quién la agendó.
//  action "mark": cambia el estatus de una cita en el CRM y lo refleja en la copia local.
//
// Solo responde con una sesión válida del reporte (encabezado x-ar-ses).
import { serve } from "https://deno.land/std@0.177.0/http/server.ts";

const GHL_TOKEN = Deno.env.get("AR_GHL_TOKEN") ?? "";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const GHL = "https://services.leadconnectorhq.com";
const LOC = "ez4QcQYqIRKvgT8fIQ22";
const CAL: Record<string, string> = { Orlando: "c7dRlzYtyYlUUZOUvrpk", Kissimmee: "r77AXpb3iS8DFZJViMSN" };
const ALLOWED_STATUS = new Set(["showed", "noshow", "cancelled", "invalid", "confirmed"]);

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-ar-ses",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...cors, "Content-Type": "application/json" } });
const SB = { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json" };
const GH = { Authorization: `Bearer ${GHL_TOKEN}`, Accept: "application/json" };

// Quién es el dueño de la sesión (para dejar constancia de quién marca cada cita).
let QUIEN: { nombre?: string; email?: string } = {};
async function sesionValida(tok: string): Promise<boolean> {
  QUIEN = {};
  if (!tok || tok.length < 16) return false;
  const r = await fetch(`${SUPABASE_URL}/rest/v1/ar_sesiones?token=eq.${encodeURIComponent(tok)}&select=creado_at,vence_at,nombre,email&limit=1`, { headers: SB });
  if (!r.ok) return false;
  const rows = await r.json();
  if (!Array.isArray(rows) || !rows[0]) return false;
  const s = rows[0];
  QUIEN = { nombre: s.nombre ?? undefined, email: s.email ?? undefined };
  const vence = s.vence_at ? Date.parse(s.vence_at) : Date.parse(s.creado_at) + 120 * 86400000;
  return vence > Date.now();
}

// Medianoche de Florida de una fecha AAAA-MM-DD, en milisegundos.
function medianocheFL(fecha: string): number {
  for (const off of ["-05:00", "-04:00"]) {
    const d = new Date(`${fecha}T00:00:00${off}`);
    const h = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", hour12: false }).format(d);
    if (Number(h) % 24 === 0) return d.getTime();
  }
  return new Date(`${fecha}T00:00:00-05:00`).getTime();
}

async function enLotes<T, R>(items: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += n) out.push(...(await Promise.all(items.slice(i, i + n).map(fn))));
  return out;
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (!GHL_TOKEN || !SUPABASE_URL || !SERVICE_KEY) return json({ error: "not_configured" }, 503);
  if (!(await sesionValida(req.headers.get("x-ar-ses") ?? ""))) return json({ error: "sin_sesion" }, 401);

  let body: any;
  try { body = await req.json(); } catch { body = {}; }
  const action = body?.action;

  try {
    if (action === "list") {
      const cal = CAL[String(body.location)];
      const fecha = String(body.date || "");
      if (!cal || !/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return json({ error: "invalid_input" }, 400);
      const ini = medianocheFL(fecha);
      const sig = new Date(`${fecha}T12:00:00Z`); sig.setUTCDate(sig.getUTCDate() + 1);
      const fin = medianocheFL(sig.toISOString().slice(0, 10));

      const r = await fetch(`${GHL}/calendars/events?locationId=${LOC}&calendarId=${cal}&startTime=${ini}&endTime=${fin - 1}`, { headers: { ...GH, Version: "2021-04-15" } });
      if (!r.ok) return json({ error: "ghl_list_failed", status: r.status }, 502);
      const events = ((await r.json()).events || []).filter((e: any) => !e.deleted);

      // Quién es cada usuario del CRM (para decir quién agendó y de qué equipo es).
      const rr = await fetch(`${SUPABASE_URL}/rest/v1/crm_roster?select=crm_user_id,name,team`, { headers: SB });
      const roster: Record<string, { name: string; team: string | null }> = {};
      if (rr.ok) for (const x of await rr.json()) roster[x.crm_user_id] = { name: x.name, team: x.team };

      // Nombre y teléfono del cliente.
      const ids = [...new Set(events.map((e: any) => e.contactId).filter(Boolean))] as string[];
      const contactos: Record<string, { name: string; phone: string }> = {};
      await enLotes(ids, 8, async (id) => {
        try {
          const c = await fetch(`${GHL}/contacts/${id}`, { headers: { ...GH, Version: "2021-07-28" } });
          if (!c.ok) return;
          const k = (await c.json()).contact || {};
          const nombre = (k.contactName || [k.firstName, k.lastName].filter(Boolean).join(" ") || "").trim();
          contactos[id] = { name: nombre, phone: k.phone || "" };
        } catch { /* sin datos del cliente: se muestra el título de la cita */ }
      });

      const citas = events.map((e: any) => {
        const b = e.createdBy?.userId || null;
        const c = contactos[e.contactId] || { name: "", phone: "" };
        return {
          id: e.id,
          start: e.startTime,
          status: e.appointmentStatus || e.status || "new",
          title: e.title || "",
          contactId: e.contactId || null,
          contactName: c.name || e.title || "",
          phone: c.phone,
          bookerId: b,
          bookerName: b && roster[b] ? roster[b].name : "",
          bookerTeam: b && roster[b] ? roster[b].team : null,
          assignedName: e.assignedUserId && roster[e.assignedUserId] ? roster[e.assignedUserId].name : "",
        };
      }).sort((a: any, b: any) => String(a.start).localeCompare(String(b.start)));

      // De paso deja la copia local al día (el tablero no espera las 3 horas).
      try {
        const filas = events.map((e: any) => ({
          id: e.id, created_by_user_id: e.createdBy?.userId || null, date_added: e.dateAdded || null,
          start_time: e.startTime || null, status: e.appointmentStatus || e.status || null, calendar_id: cal,
          location_id: LOC, deleted: false, title: e.title || null, contact_id: e.contactId || null,
          contact_name: (contactos[e.contactId]?.name) || null, synced_at: new Date().toISOString(),
        }));
        if (filas.length) {
          await fetch(`${SUPABASE_URL}/rest/v1/ghl_appointments?on_conflict=id`, {
            method: "POST", headers: { ...SB, Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify(filas),
          });
        }
      } catch { /* no crítico */ }

      return json({ ok: true, date: fecha, location: body.location, citas });
    }

    if (action === "mark") {
      const { appointmentId, status } = body;
      if (!appointmentId || !ALLOWED_STATUS.has(status)) return json({ error: "invalid_input" }, 400);
      const g = await fetch(`${GHL}/calendars/events/appointments/${appointmentId}`, {
        method: "PUT",
        headers: { ...GH, Version: "2021-04-15", "Content-Type": "application/json" },
        body: JSON.stringify({ appointmentStatus: status }),
      });
      if (!g.ok) return json({ error: "ghl_update_failed", status: g.status, detail: (await g.text()).slice(0, 300) }, 502);
      await fetch(`${SUPABASE_URL}/rest/v1/ghl_appointments?id=eq.${encodeURIComponent(appointmentId)}`, {
        method: "PATCH", headers: { ...SB, Prefer: "return=minimal" }, body: JSON.stringify({ status }),
      });
      // Constancia: quién marcó, qué puso y a qué hora (el CRM no guarda quién fue).
      await fetch(`${SUPABASE_URL}/rest/v1/ar_citas_marcas`, {
        method: "POST", headers: { ...SB, Prefer: "return=minimal" },
        body: JSON.stringify({ appointment_id: appointmentId, estatus: status, marcado_por: body.usuario || QUIEN.nombre || null, correo: QUIEN.email || null }),
      }).catch(() => {});
      return json({ ok: true });
    }

    return json({ error: "invalid_action" }, 400);
  } catch (e) {
    return json({ error: "upstream_failed", message: String(e) }, 502);
  }
});
