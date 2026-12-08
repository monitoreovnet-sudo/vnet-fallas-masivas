import { json, badRequest, forbidden, currentUserEmail, getCurrentUser, logCambio, nowIso } from "../../_lib/helpers.js";
import { sentenciaOnuTicket } from "../../_lib/onus-ticket.js";
import { programarReevaluacion } from "../../_lib/asociacion.js";
import { verificarTokenDuplicado } from "../../_lib/auth.js";
import { registrarUso, escrituras } from "../../_lib/uso-d1.js";
import { normCedula, normSerial } from "../../_lib/clientes.js";

// GET /api/tickets?cmr=326159&estado=EN+CURSO&oficina_id=3&limit=50
export async function onRequestGet({ request, env }) {
  const db = env.DB;
  const url = new URL(request.url);
  const cmr = url.searchParams.get("cmr");
  const estado = url.searchParams.get("estado");
  const oficinaId = url.searchParams.get("oficina_id");
  const limit = Math.min(Number(url.searchParams.get("limit") || 100), 500);

  let sql = `
    SELECT t.*, o.nombre AS oficina_nombre,
      (SELECT COUNT(*) FROM ticket_puertos p WHERE p.ticket_id = t.id) AS total_puertos
    FROM tickets t
    LEFT JOIN oficinas o ON o.id = t.oficina_id
    WHERE 1 = 1
  `;
  const binds = [];

  if (cmr) {
    sql += " AND t.ticket_cmr LIKE ?";
    binds.push(`%${cmr}%`);
  }
  if (estado) {
    sql += " AND t.estado_ticket = ?";
    binds.push(estado);
  }
  if (oficinaId) {
    sql += " AND t.oficina_id = ?";
    binds.push(oficinaId);
  }

  sql += " ORDER BY t.creado_en DESC LIMIT ?";
  binds.push(limit);

  const stmt = db.prepare(sql).bind(...binds);
  const { results } = await stmt.all();
  return json({ tickets: results });
}

const MAX_ONUS = 3000;
// POST /api/tickets
// Crea el ticket junto con todos sus OLT/Tarjeta/Puerto en una sola operación.
export async function onRequestPost({ request, env, waitUntil }) {
  const db = env.DB;
  const body = await request.json();
  const usuario = currentUserEmail(request);
  // La Fecha del registro del CDA es automática: si no llega, se pone la hora actual de Caracas (UTC-4).
  if (!String(body.fecha_apertura_cda || "").trim()) body.fecha_apertura_cda = new Date(Date.now() - 4 * 3600000).toISOString().slice(0, 16);

  const {
    ticket_cmr,
    tickets_vinculados,
    fecha_apertura_cda,
    fecha_falla,
    fecha_apertura_cmr,
    fecha_solucion_cmr,
    fecha_cierre_cmr,
    fecha_solucion_cda,
    fecha_cierre_cda,
    estado_ticket,
    unidad_resolutoria,
    categoria_afectacion,
    afectacion,
    comentario,
    descripcion,
    avance_cmr,
    causa_falla,
    correctivo,
    oficina_id,
    puertos, // [{ olt, tarjeta, puerto, sector, edificio, ubicacion, no_clientes_reportaron, nro_clientes_afectados }]
    onus, // opcional: ONUs de los archivos de SmartOLT [{ olt, tarjeta, puerto, serial, cuenta, cedula, nombre, estado, direccion }]
  } = body;

  if (!ticket_cmr || !/^[0-9]+$/.test(String(ticket_cmr))) {
    return badRequest("El Ticket CMR-COR es obligatorio y debe contener solo números.");
  }
  if (!Array.isArray(puertos) || puertos.length === 0) {
    return badRequest("Debe incluir al menos un OLT/Tarjeta/Puerto afectado.");
  }

  const existing = await db.prepare("SELECT id FROM tickets WHERE ticket_cmr = ?").bind(String(ticket_cmr)).first();
  // Ticket repetido: ya no se pide contraseña (el usuario confirma con "Continuar" en pantalla); los registros
  // (OLT/Tarjeta/Puerto) se AGREGAN al ticket existente y sus datos generales no se tocan.
  const agregando = !!existing;

  // Ticket NUEVO: las tres fechas son obligatorias (los registros que se agregan a un ticket existente no tocan sus datos generales).
  if (!agregando) {
    // La Fecha del registro del CDA es automática: si no llega, se pone la hora actual de Caracas (UTC-4).
    const OBLIG = { fecha_apertura_cmr: "Fecha de Apertura del CMR", fecha_apertura_cda: "Fecha del registro del CDA", fecha_falla: "Fecha de la Falla" };
    const FECHA_OBL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;
    for (const [campo, nombre] of Object.entries(OBLIG)) {
      const v = String(body[campo] || "").trim();
      if (!v) return badRequest(`La ${nombre} es obligatoria.`);
      if (!FECHA_OBL.test(v)) return badRequest(`La ${nombre} no tiene un formato válido.`);
    }
  }

  // El ticket puede abarcar varias oficinas (una por cada OLT registrado).
  // El campo tickets.oficina_id guarda la primera como oficina "principal"
  // para efectos de listado/filtro; la oficina real de cada OLT queda en
  // ticket_puertos.oficina_id.
  // Estado al crear: RESUELTO admite fechas de solución; CERRADO admite también las de cierre. En otros estados se ignoran.
  const estadoFinal = estado_ticket || "EN CURSO (ASIGNADO)";
  const esResuelto = estadoFinal === "RESUELTO" || estadoFinal === "CERRADO";
  const esCerrado = estadoFinal === "CERRADO";

  if (esResuelto) {
    const user = await getCurrentUser(db, request);
    if (!["administrador", "supervisor"].includes(user.rol)) {
      return forbidden("Solo administradores y supervisores pueden crear un ticket en estado RESUELTO o CERRADO.");
    }
  }

  const limpia = (v) => String(v || "").trim() || null;
  const sCmr = esResuelto ? limpia(fecha_solucion_cmr) : null;
  const cCmr = esCerrado ? limpia(fecha_cierre_cmr) : null;
  const cCda = esCerrado ? limpia(fecha_cierre_cda) : null;
  let sCda = esResuelto ? limpia(fecha_solucion_cda) : null;
  if (!sCda && cCda) sCda = cCda;   // sin fecha de solución del CDA pero con cierre del CDA: la solución toma la fecha del cierre
  const avanceFinal = esResuelto ? (String(avance_cmr || "").trim().slice(0, 2000) || null) : null;
  const causaFinal = esResuelto ? (String(causa_falla || "").trim().slice(0, 2000) || null) : null;
  const correctivoFinal = esResuelto ? (String(correctivo || "").trim().slice(0, 2000) || null) : null;
  const FECHA = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;
  if ([sCmr, cCmr, sCda, cCda].some((v) => v && !FECHA.test(v))) return badRequest("Alguna fecha de solución o cierre no tiene un formato válido.");

  const oficinaPrincipal = oficina_id || (puertos.find((p) => p.oficina_id) || {}).oficina_id || null;

  const insertTicket = agregando ? null : await db
    .prepare(
      `INSERT INTO tickets
        (ticket_cmr, tickets_vinculados, fecha_apertura_cda, fecha_apertura_cmr, fecha_falla, estado_ticket, fecha_solucion_cmr, fecha_solucion_cda,
         unidad_resolutoria, categoria_afectacion, afectacion, comentario, descripcion, avance_cmr, oficina_id, creado_por, creado_en, actualizado_en)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now','-4 hours'), datetime('now','-4 hours'))`
    )
    .bind(
      String(ticket_cmr),
      tickets_vinculados || null,
      fecha_apertura_cda || null,
      fecha_apertura_cmr || null,
      fecha_falla || null,
      estadoFinal,
      sCmr,
      sCda,
      unidad_resolutoria || null,
      categoria_afectacion || null,
      afectacion || null,
      comentario || null,
      descripcion || null,
      avanceFinal,
      oficinaPrincipal,
      usuario
    )
    .run();

  const ticketId = agregando ? existing.id : insertTicket.meta.last_row_id;

  // Integridad: oficinas especiales sin ubicación física => todo "N/A" (aunque el cliente envíe otra cosa)
  const NOMBRES_NA = ["LÓGICO", "SOPORTE TÉCNICO PERO NO APLICA", "CENTRAL TELEFÓNICA", "HERRAMIENTAS VNET", "MERCADEO", "PAGOS"];
  const { results: ofNA } = await db
    .prepare(`SELECT id FROM oficinas WHERE nombre IN (${NOMBRES_NA.map(() => "?").join(",")})`)
    .bind(...NOMBRES_NA)
    .all();
  const idsNA = new Set((ofNA || []).map((o) => Number(o.id)));
  for (const p of puertos) {
    if (p.oficina_id && idsNA.has(Number(p.oficina_id))) {
      p.olt = p.tarjeta = p.puerto = p.sector = p.edificio = "N/A";
    }
  }

  for (const p of puertos) {
    const ins = await db
      .prepare(
        `INSERT INTO ticket_puertos
          (ticket_id, oficina_id, olt, tarjeta, puerto, sector, edificio, ubicacion, no_clientes_reportaron, nro_clientes_afectados, estado_puerto,
           fecha_solucion_cmr, fecha_solucion_cda, fecha_cierre_cmr, fecha_cierre_cda, causa_falla, correctivo, creado_en, actualizado_en)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now','-4 hours'), datetime('now','-4 hours'))`
      )
      .bind(
        ticketId,
        p.oficina_id || null,
        p.olt,
        p.tarjeta,
        p.puerto,
        p.sector || "DESCONOCIDO",
        p.edificio || "DESCONOCIDO",
        String(p.ubicacion || "").trim().slice(0, 200) || null,
        Number(p.no_clientes_reportaron || 0),
        Number(p.nro_clientes_afectados || 0),
        esResuelto ? estadoFinal : (p.estado_puerto || "EN CURSO (ASIGNADO)"),
        sCmr,
        sCda,
        cCmr,
        cCda,
        causaFinal,
        correctivoFinal
      )
      .run();

    await logCambio(db, {
      ticket_id: ticketId,
      ticket_puerto_id: ins.meta.last_row_id,
      tipo_cambio: "creacion",
      campo: "puerto",
      valor_anterior: null,
      valor_nuevo: `${p.olt} | ${p.tarjeta} | ${p.puerto}`,
      usuario_email: usuario,
    });
  }

  // ONUs de SmartOLT o archivo ya cruzado del ticket. Si falla no se pierde el ticket ya creado.
  let onusGuardadas = 0;
  if (Array.isArray(onus) && onus.length) {
    if (onus.length > MAX_ONUS) {
      return badRequest(`Solo se pueden subir un máximo de ${MAX_ONUS.toLocaleString("es-VE")} ONUs a la vez (el archivo trae ${onus.length.toLocaleString("es-VE")}).`);
    }
    try {
      const t = (v, n) => String(v ?? "").trim().slice(0, n) || null;
      const ahora = nowIso();
      let archivoId = null;
      const meta = body.archivo_meta && Array.isArray(body.archivo_meta.columnas) && body.archivo_meta.columnas.length ? body.archivo_meta : null;
      if (meta) {
        const insArc = await db.prepare(
          `INSERT INTO ticket_archivos_clientes (ticket_id, nombre_archivo, formato, hoja_nombre, columnas_json, total_filas, subido_por, subido_en)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          ticketId,
          t(meta.nombre_archivo, 200) || "clientes.xlsx",
          meta.formato === "csv" ? "csv" : "xlsx",
          t(meta.hoja_nombre, 60) || "Clientes",
          JSON.stringify(meta.columnas.map((c) => String(c ?? "").trim())),
          onus.length,
          usuario,
          ahora
        ).run();
        archivoId = insArc.meta.last_row_id;
      }
      const stmts = onus.map((o) => sentenciaOnuTicket(db, ticketId, o, ahora, archivoId));
      let esc = 0;
      for (let i = 0; i < stmts.length; i += 50) esc += escrituras(await db.batch(stmts.slice(i, i + 50)));
      onusGuardadas = stmts.length;
      await registrarUso(db, "ticket_onus", esc);
    } catch (e) { onusGuardadas = -1; }
  }

  await logCambio(db, {
    ticket_id: ticketId,
    tipo_cambio: "creacion",
    campo: "ticket",
    valor_anterior: null,
    valor_nuevo: agregando
      ? `Ticket ${ticket_cmr} ya existía: se agregaron ${puertos.length} registro(s) con confirmación de contraseña`
      : `Ticket ${ticket_cmr} creado con ${puertos.length} puerto(s)`,
    usuario_email: usuario,
  });

  await programarReevaluacion({ env, waitUntil }, [ticketId]);
  return json({ id: ticketId, ticket_cmr: String(ticket_cmr), creado_en: nowIso(), agregado: agregando, onus_guardadas: onusGuardadas }, 201);
}
