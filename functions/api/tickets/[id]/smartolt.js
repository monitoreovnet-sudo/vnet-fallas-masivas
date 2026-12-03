import { json, badRequest, notFound, currentUserEmail, logCambio, nowIso } from "../../../_lib/helpers.js";
import { programarReevaluacion } from "../../../_lib/asociacion.js";
import { registrarUso, escrituras } from "../../../_lib/uso-d1.js";
import { sentenciaOnuTicket } from "../../../_lib/onus-ticket.js";

const MAX_AGREGAR = 500, MAX_ONUS = 3000, MARCA = "— Análisis SmartOLT —";
const t = (v, n) => String(v ?? "").trim().slice(0, n) || null;
const numTxt = (v) => { const m = /\d+/.exec(String(v ?? "")); return m ? m[0] : null; };

export async function onRequestPost({ request, env, params, waitUntil }) {
  const db = env.DB;
  const usuario = currentUserEmail(request);
  const body = await request.json().catch(() => ({}));

  const ticket = await db.prepare("SELECT * FROM tickets WHERE id = ? OR ticket_cmr = ?").bind(params.id, params.id).first();
  if (!ticket) return notFound("Ticket no encontrado");
  if (["RESUELTO", "CERRADO"].includes(ticket.estado_ticket)) {
    return badRequest(`El ticket está ${ticket.estado_ticket}: no se le pueden agregar puertos con SmartOLT.`);
  }

  const agregar = Array.isArray(body.agregar) ? body.agregar : [];
  const actualizar = Array.isArray(body.actualizar) ? body.actualizar : [];
  const onus = Array.isArray(body.onus) ? body.onus : [];
  const meta = body.archivo_meta && Array.isArray(body.archivo_meta.columnas) && body.archivo_meta.columnas.length ? body.archivo_meta : null;

  if (agregar.length > MAX_AGREGAR) return badRequest(`Máximo ${MAX_AGREGAR} puertos nuevos por carga.`);
  if (onus.length > MAX_ONUS) return badRequest(`Solo se pueden subir un máximo de ${MAX_ONUS.toLocaleString("es-VE")} ONUs a la vez (el archivo trae ${onus.length.toLocaleString("es-VE")}).`);
  if (!agregar.length && !actualizar.length && !onus.length && !body.descripcion_bloque) return badRequest("No hay nada que guardar.");

  const cant = (v) => (/^\d+$/.test(String(v ?? "").trim()) && Number.isSafeInteger(Number(v)) ? Number(v) : null);
  for (const p of agregar) {
    if (!p || !t(p.olt, 80) || !t(p.tarjeta, 40) || !t(p.puerto, 40) || !/^\d+$/.test(String(p.oficina_id ?? "")) || cant(p.nro_clientes_afectados) === null) {
      return badRequest("Algún puerto nuevo no es válido (OLT, tarjeta, puerto, oficina y clientes afectados son obligatorios).");
    }
  }
  for (const a of actualizar) if (!a || !/^\d+$/.test(String(a.id ?? "")) || cant(a.nro_clientes_afectados) === null) return badRequest("Algún cambio de clientes afectados no es válido.");

  const ref = await db.prepare("SELECT estado_puerto FROM ticket_puertos WHERE ticket_id = ? ORDER BY id LIMIT 1").bind(ticket.id).first();
  const estadoPuerto = (ref && ref.estado_puerto) || "EN CURSO (ASIGNADO)";

  // 1) puertos nuevos
  const existentes = (await db.prepare("SELECT olt, tarjeta, puerto FROM ticket_puertos WHERE ticket_id = ?").bind(ticket.id).all()).results
    .map((r) => `${String(r.olt).toUpperCase()}|${r.tarjeta}|${r.puerto}`);
  const ya = new Set(existentes);
  let agregados = 0, omitidos = 0;
  for (const p of agregar) {
    const k = `${String(p.olt).trim().toUpperCase()}|${String(p.tarjeta).trim()}|${String(p.puerto).trim()}`;
    if (ya.has(k)) { omitidos++; continue; }
    ya.add(k);
    const ins = await db.prepare(
      `INSERT INTO ticket_puertos (ticket_id, oficina_id, olt, tarjeta, puerto, sector, edificio, ubicacion, no_clientes_reportaron, nro_clientes_afectados, estado_puerto, creado_en, actualizado_en)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, datetime('now','-4 hours'), datetime('now','-4 hours'))`)
      .bind(ticket.id, Number(p.oficina_id), t(p.olt, 80), t(p.tarjeta, 40), t(p.puerto, 40), t(p.sector, 120) || "DESCONOCIDO", t(p.edificio, 120) || "DESCONOCIDO",
        t(p.ubicacion, 200), cant(p.nro_clientes_afectados), estadoPuerto).run();
    agregados++;
    await logCambio(db, { ticket_id: ticket.id, ticket_puerto_id: ins.meta.last_row_id, tipo_cambio: "creacion", campo: "puerto",
      valor_anterior: null, valor_nuevo: `${p.olt} | ${p.tarjeta} | ${p.puerto} (agregado desde SmartOLT, ${cant(p.nro_clientes_afectados)} afectados)`, usuario_email: usuario });
  }

  // 2) clientes afectados aceptados puerto por puerto
  let actualizados = 0;
  for (const a of actualizar) {
    const actual = await db.prepare("SELECT id, nro_clientes_afectados FROM ticket_puertos WHERE id = ? AND ticket_id = ?").bind(a.id, ticket.id).first();
    if (!actual) continue;
    const nuevo = cant(a.nro_clientes_afectados);
    if (Number(actual.nro_clientes_afectados) === nuevo) continue;
    await db.prepare("UPDATE ticket_puertos SET nro_clientes_afectados = ?, actualizado_en = ? WHERE id = ?").bind(nuevo, nowIso(), actual.id).run();
    actualizados++;
    await logCambio(db, { ticket_id: ticket.id, ticket_puerto_id: actual.id, tipo_cambio: "puerto", campo: "nro_clientes_afectados",
      valor_anterior: actual.nro_clientes_afectados, valor_nuevo: nuevo, usuario_email: usuario });
  }

  // 3) ONUs y archivo original
  let onusGuardadas = 0, onusError = null;
  if (onus.length) {
    try {
      const ahora = nowIso();
      let archivoId = null;
      if (meta) {
        const insArc = await db.prepare(
          `INSERT INTO ticket_archivos_clientes (ticket_id, nombre_archivo, formato, hoja_nombre, columnas_json, total_filas, subido_por, subido_en)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          ticket.id,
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

      const stmts = [];
      const oltsArchivo = [...new Set(onus.map((o) => t(o.olt, 80)).filter(Boolean))];
      if (meta && oltsArchivo.length) {
        for (const olt of oltsArchivo) {
          stmts.push(db.prepare("DELETE FROM ticket_onus WHERE ticket_id = ? AND UPPER(olt) = UPPER(?) AND cli_cuenta IS NULL").bind(ticket.id, olt));
        }
      }
      const llaves = new Map();
      onus.forEach((o) => {
        const olt = t(o.olt, 80), tar = t(o.tarjeta, 30), pue = t(o.puerto, 30);
        llaves.set(`${olt}|${tar}|${pue}`, [olt, tar, pue]);
      });
      for (const [olt, tar, pue] of llaves.values()) {
        const nt = numTxt(tar), np = numTxt(pue);
        if (olt && nt && np) {
          stmts.push(
            db.prepare("DELETE FROM ticket_onus WHERE ticket_id = ? AND UPPER(olt) = UPPER(?) AND (tarjeta IN (?, ?) AND puerto IN (?, ?))")
              .bind(ticket.id, olt, tar, nt, pue, np)
          );
        } else {
          stmts.push(db.prepare("DELETE FROM ticket_onus WHERE ticket_id = ? AND olt IS ? AND tarjeta IS ? AND puerto IS ?").bind(ticket.id, olt, tar, pue));
        }
      }
      onus.forEach((o) => stmts.push(sentenciaOnuTicket(db, ticket.id, o, ahora, archivoId)));
      let esc = 0;
      for (let i = 0; i < stmts.length; i += 50) esc += escrituras(await db.batch(stmts.slice(i, i + 50)));
      onusGuardadas = onus.length;
      await registrarUso(db, "ticket_onus", esc);
    } catch (e) {
      onusGuardadas = -1;
      onusError = e.message;
    }
  }

  // 4) descripción
  let descripcion = false;
  const bloque = String(body.descripcion_bloque || "").trim();
  if (bloque.startsWith(MARCA)) {
    const base = String(ticket.descripcion || "");
    const i = base.indexOf(MARCA);
    const sin = (i >= 0 ? base.slice(0, i) : base).replace(/\s+$/, "");
    const nueva = ((sin ? sin + "\n\n" : "") + bloque).slice(0, 20000);
    await db.prepare("UPDATE tickets SET descripcion = ?, actualizado_en = ? WHERE id = ?").bind(nueva, nowIso(), ticket.id).run();
    descripcion = true;
    await logCambio(db, { ticket_id: ticket.id, tipo_cambio: "edicion", campo: "descripcion", valor_anterior: "(sin análisis SmartOLT previo)", valor_nuevo: "Análisis SmartOLT agregado", usuario_email: usuario });
  }

  await programarReevaluacion({ env, waitUntil }, [ticket.id]);
  return json({ ok: true, agregados, omitidos, actualizados, onus_guardadas: onusGuardadas, onus_error: onusError, descripcion });
}
