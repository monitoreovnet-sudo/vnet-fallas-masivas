// Paso 6: consulta de clientes afectados (auditorías vigentes y archivos/ONUs guardadas en los tickets).
import { mapaEquivalencias, canon, numDe, variantes } from "./asociacion.js";
import { clasificar } from "./cruce.js";

export const TIPOS_AFECTACION = ["falla", "powerfail", "caida_previa"];
const MAX_FILAS = 60000;
const FECHA = /^\d{4}-\d{2}-\d{2}$/;

export async function consultarClientes(db, f) {
  const eq = await mapaEquivalencias(db);
  const tipos = (f.tipos || []).filter((t) => TIPOS_AFECTACION.includes(t));
  if (!tipos.length) tipos.push("falla", "powerfail");

  // 1) Filas de auditorías vigentes (si el ticket NO tiene ticket_onus propios)
  const whereAud = [
    ...(f.historico ? [] : ["ta.vigente = 1"]),
    `o.clasificacion IN (${tipos.map(() => "?").join(",")})`,
    "NOT EXISTS (SELECT 1 FROM ticket_onus tx WHERE tx.ticket_id = ta.ticket_id)",
  ];
  const bindsAud = [...tipos];
  if (f.ticket) { whereAud.push("t.ticket_cmr LIKE ?"); bindsAud.push(`%${String(f.ticket).replace(/[^\dA-Za-z-]/g, "")}%`); }
  if (f.estado_ticket) { whereAud.push("t.estado_ticket = ?"); bindsAud.push(String(f.estado_ticket)); }
  if (f.olt) {
    const co = canon(f.olt, eq), vs = co ? variantes(co, eq) : [String(f.olt).trim().toUpperCase()];
    whereAud.push(`ta.olt IN (${vs.map(() => "?").join(",")})`); bindsAud.push(...vs);
  }
  if (FECHA.test(f.desde || "")) { whereAud.push("a.fecha_auditoria_local >= ?"); bindsAud.push(f.desde + "T00:00:00"); }
  if (FECHA.test(f.hasta || "")) { whereAud.push("a.fecha_auditoria_local <= ?"); bindsAud.push(f.hasta + "T23:59:59"); }

  const filasAud = (await db.prepare(
    `SELECT ta.ticket_id, t.ticket_cmr, t.estado_ticket, t.fecha_falla, t.fecha_apertura_cda, t.fecha_apertura_cmr, t.fecha_solucion_cda AS t_sol_cda, t.fecha_solucion_cmr AS t_sol_cmr,
            ta.olt, ta.tarjeta, ta.puerto, a.fecha_auditoria_local, ta.revisar_duplicado AS duplicado,
            o.clasificacion, o.status, o.last_status_change, o.sn AS serial_onu, o.cuenta, o.cli_nombre, o.cli_tel_casa, o.cli_tel_oficina, o.cli_telefono,
            NULL AS cli_correo, NULL AS cli_estado_geo, NULL AS cli_municipio, NULL AS cli_parroquia, NULL AS cli_edificio, NULL AS cli_oficina,
            o.cli_ident_externo, o.cli_cedula, o.cli_sector, o.cli_estado_contrato, o.name_smartolt, o.base_desactualizada,
            NULL AS archivo_id, NULL AS raw_json, NULL AS cruce_metodo, 0 AS es_ticket_onu
       FROM ticket_auditoria ta
       JOIN tickets t ON t.id = ta.ticket_id
       JOIN auditorias a ON a.id = ta.auditoria_id
       JOIN auditoria_onus o ON o.auditoria_id = ta.auditoria_id AND o.olt_nombre = ta.olt AND o.tarjeta = ta.tarjeta AND o.puerto = ta.puerto
      WHERE ${whereAud.join(" AND ")}
      ORDER BY t.ticket_cmr DESC, ta.olt, ta.tarjeta, ta.puerto, CAST(o.onu_num AS INTEGER) LIMIT ${MAX_FILAS + 1}`).bind(...bindsAud).all()).results;

  // 2) Filas guardadas directamente en ticket_onus (Flujo 1 archivo cruzado / Flujo 2 SmartOLT)
  const whereOnu = ["1 = 1"];
  const bindsOnu = [];
  if (f.ticket) { whereOnu.push("t.ticket_cmr LIKE ?"); bindsOnu.push(`%${String(f.ticket).replace(/[^\dA-Za-z-]/g, "")}%`); }
  if (f.estado_ticket) { whereOnu.push("t.estado_ticket = ?"); bindsOnu.push(String(f.estado_ticket)); }
  if (f.olt) {
    const co = canon(f.olt, eq), vs = co ? variantes(co, eq) : [String(f.olt).trim().toUpperCase()];
    whereOnu.push(`o.olt IN (${vs.map(() => "?").join(",")})`); bindsOnu.push(...vs);
  }
  if (FECHA.test(f.desde || "")) { whereOnu.push("REPLACE(COALESCE(o.cruce_fecha, o.creado_en), ' ', 'T') >= ?"); bindsOnu.push(f.desde + "T00:00:00"); }
  if (FECHA.test(f.hasta || "")) { whereOnu.push("REPLACE(COALESCE(o.cruce_fecha, o.creado_en), ' ', 'T') <= ?"); bindsOnu.push(f.hasta + "T23:59:59"); }

  let filasOnu = [];
  try {
    filasOnu = (await db.prepare(
      `SELECT o.ticket_id, t.ticket_cmr, t.estado_ticket, t.fecha_falla, t.fecha_apertura_cda, t.fecha_apertura_cmr, t.fecha_solucion_cda AS t_sol_cda, t.fecha_solucion_cmr AS t_sol_cmr,
              o.olt, o.tarjeta, o.puerto, REPLACE(COALESCE(o.cruce_fecha, o.creado_en), ' ', 'T') AS fecha_auditoria_local, 0 AS duplicado,
              NULL AS clasificacion, o.estado AS status, NULL AS last_status_change, o.serial AS serial_onu,
              COALESCE(o.cli_cuenta, o.cuenta) AS cuenta, COALESCE(o.cli_nombre, o.nombre) AS cli_nombre,
              o.cli_tel_casa, o.cli_tel_oficina, NULL AS cli_telefono,
              o.cli_correo, o.cli_estado_geo, o.cli_municipio, o.cli_parroquia, o.cli_edificio, o.cli_oficina,
              NULL AS cli_ident_externo, COALESCE(o.cli_cedula, o.cedula) AS cli_cedula, o.cli_sector, o.cli_estado_contrato,
              o.nombre AS name_smartolt, 0 AS base_desactualizada,
              o.archivo_id, o.raw_json, o.cruce_metodo, 1 AS es_ticket_onu
         FROM ticket_onus o
         JOIN tickets t ON t.id = o.ticket_id
        WHERE ${whereOnu.join(" AND ")}
        ORDER BY t.ticket_cmr DESC, o.olt, o.id LIMIT ${MAX_FILAS + 1}`).bind(...bindsOnu).all()).results;
  } catch (e) {
    filasOnu = (await db.prepare(
      `SELECT o.ticket_id, t.ticket_cmr, t.estado_ticket, t.fecha_falla, t.fecha_apertura_cda, t.fecha_apertura_cmr, t.fecha_solucion_cda AS t_sol_cda, t.fecha_solucion_cmr AS t_sol_cmr,
              o.olt, o.tarjeta, o.puerto, REPLACE(COALESCE(o.cruce_fecha, o.creado_en), ' ', 'T') AS fecha_auditoria_local, 0 AS duplicado,
              NULL AS clasificacion, o.estado AS status, NULL AS last_status_change, o.serial AS serial_onu,
              COALESCE(o.cli_cuenta, o.cuenta) AS cuenta, COALESCE(o.cli_nombre, o.nombre) AS cli_nombre,
              o.cli_tel_casa, o.cli_tel_oficina, NULL AS cli_telefono,
              o.cli_correo, NULL AS cli_estado_geo, o.cli_municipio, o.cli_parroquia, NULL AS cli_edificio, NULL AS cli_oficina,
              NULL AS cli_ident_externo, COALESCE(o.cli_cedula, o.cedula) AS cli_cedula, o.cli_sector, o.cli_estado_contrato,
              o.nombre AS name_smartolt, 0 AS base_desactualizada,
              NULL AS archivo_id, NULL AS raw_json, o.cruce_metodo, 1 AS es_ticket_onu
         FROM ticket_onus o
         JOIN tickets t ON t.id = o.ticket_id
        WHERE ${whereOnu.join(" AND ")}
        ORDER BY t.ticket_cmr DESC, o.olt, o.id LIMIT ${MAX_FILAS + 1}`).bind(...bindsOnu).all()).results;
  }

  const filas = [...filasOnu, ...filasAud];
  const truncado = filas.length > MAX_FILAS;
  if (truncado) filas.length = MAX_FILAS;

  // Registro del ticket que cubre cada puerto: de ahí salen oficina y cierres
  const ids = [...new Set(filas.map((r) => r.ticket_id))];
  const regsPorTicket = new Map();
  for (let i = 0; i < ids.length; i += 80) {
    const parte = ids.slice(i, i + 80);
    const regs = (await db.prepare(
      `SELECT p.ticket_id, p.oficina_id, o.nombre AS oficina_nombre, p.olt, p.tarjeta, p.puerto,
              p.fecha_solucion_cda, p.fecha_solucion_cmr, p.fecha_cierre_cda, p.fecha_cierre_cmr
         FROM ticket_puertos p LEFT JOIN oficinas o ON o.id = p.oficina_id WHERE p.ticket_id IN (${parte.map(() => "?").join(",")})`).bind(...parte).all()).results;
    regs.forEach((r) => {
      if (!regsPorTicket.has(r.ticket_id)) regsPorTicket.set(r.ticket_id, []);
      regsPorTicket.get(r.ticket_id).push({ ...r, canon: canon(r.olt, eq), tar: numDe(r.tarjeta), pue: numDe(r.puerto) });
    });
  }

  // Metadatos de archivos subidos (para descargar en el mismo formato)
  const archivos = {};
  const arcIds = [...new Set(filas.map((r) => r.archivo_id).filter(Boolean))];
  if (arcIds.length) {
    try {
      for (let i = 0; i < arcIds.length; i += 80) {
        const parte = arcIds.slice(i, i + 80);
        const arcs = (await db.prepare(`SELECT id, nombre_archivo, formato, hoja_nombre, columnas_json FROM ticket_archivos_clientes WHERE id IN (${parte.map(() => "?").join(",")})`).bind(...parte).all()).results;
        arcs.forEach((a) => {
          let columnas = [];
          try { columnas = JSON.parse(a.columnas_json); } catch { columnas = []; }
          archivos[a.id] = { id: a.id, nombre_archivo: a.nombre_archivo, formato: a.formato, hoja_nombre: a.hoja_nombre, columnas };
        });
      }
    } catch (e) { /* migración 053 sin aplicar */ }
  }

  const filtroOficina = f.oficina_id ? String(f.oficina_id) : "";
  let nombreOficinaFiltro = null;
  if (filtroOficina) {
    const ofRow = await db.prepare("SELECT nombre FROM oficinas WHERE id = ?").bind(Number(filtroOficina)).first();
    nombreOficinaFiltro = ofRow ? ofRow.nombre.trim().toUpperCase() : null;
  }

  const salida = [];
  let sinCruzarExcl = 0, noActivosExcl = 0;
  for (const r of filas) {
    let clasif = r.clasificacion;
    if (r.es_ticket_onu) {
      const c = clasificar(r.status);
      clasif = c === "powerfail" ? "powerfail" : "falla";
      if (!tipos.includes(clasif)) continue;
    }

    const co = canon(r.olt, eq);
    const rTar = numDe(r.tarjeta), rPue = numDe(r.puerto);
    const listaRegs = regsPorTicket.get(r.ticket_id) || [];
    const cubre = listaRegs.filter((g) => co && g.canon === co && (g.tar === null || g.tar === rTar) && (g.tar === null || g.pue === null || g.pue === rPue));
    cubre.sort((a, b) => ((b.tar !== null) + (b.pue !== null)) - ((a.tar !== null) + (a.pue !== null)));
    const g = cubre[0] || listaRegs[0] || null;

    if (filtroOficina) {
      const coincideId = g && String(g.oficina_id) === filtroOficina;
      const coincideNombre = nombreOficinaFiltro && r.cli_oficina && r.cli_oficina.trim().toUpperCase() === nombreOficinaFiltro;
      if (!coincideId && !coincideNombre) continue;
    }

    const esArchivoCruzado = r.cruce_metodo === "archivo_cruzado";
    const tieneCliente = !!(r.cuenta || esArchivoCruzado);
    const estContrato = String(r.cli_estado_contrato || "").trim().toLowerCase();
    const activo = estContrato === "activo" || (esArchivoCruzado && estContrato === "");

    if (!tieneCliente) { if (!f.sin_cruzar) { sinCruzarExcl++; continue; } }
    else if (f.activos && !activo) { noActivosExcl++; continue; }

    let raw = null;
    if (r.raw_json) { try { raw = JSON.parse(r.raw_json); } catch { raw = null; } }

    salida.push({
      ticket_cmr: r.ticket_cmr, estado_ticket: r.estado_ticket, fecha_falla: r.fecha_falla,
      oficina: r.cli_oficina || (g ? g.oficina_nombre : null),
      olt: r.olt,
      tarjeta: rTar !== null ? rTar : r.tarjeta,
      puerto: rPue !== null ? rPue : r.puerto,
      fecha_auditoria: r.fecha_auditoria_local, clasificacion: clasif, estado_onu: r.status, ultimo_cambio: r.last_status_change,
      serial: r.serial_onu || null,
      cuenta: r.cuenta, nombre: r.cli_nombre, telefono_casa: r.cli_tel_casa || r.cli_telefono || null, telefono_oficina: r.cli_tel_oficina || null,
      correo: r.cli_correo || null, estado_geo: r.cli_estado_geo || null, ciudad: r.cli_municipio || null, localidad: r.cli_parroquia || null,
      sector: r.cli_sector, edificio: r.cli_edificio || null,
      identificacion_externo: r.cli_ident_externo || r.cli_cedula || null, estado_contrato: r.cli_estado_contrato,
      observacion: tieneCliente ? "" : "Sin cruzar" + (r.name_smartolt ? " · " + r.name_smartolt : ""),
      apertura_cda: r.fecha_apertura_cda, apertura_cmr: r.fecha_apertura_cmr,
      solucion_cda: (g && g.fecha_solucion_cda) || r.t_sol_cda || null, solucion_cmr: (g && g.fecha_solucion_cmr) || r.t_sol_cmr || null,
      cierre_cda: g ? g.fecha_cierre_cda : null, cierre_cmr: g ? g.fecha_cierre_cmr : null,
      duplicado: r.duplicado ? 1 : 0, base_desactualizada: r.base_desactualizada ? 1 : 0,
      archivo_id: r.archivo_id || null, raw,
    });
  }
  const cuentas = new Set(salida.filter((x) => x.cuenta).map((x) => x.cuenta));
  return {
    filas: salida,
    archivos,
    resumen: { onus: salida.length, clientes: cuentas.size, tickets: new Set(salida.map((x) => x.ticket_cmr)).size,
      sin_cruzar_excluidas: sinCruzarExcl, no_activos_excluidos: noActivosExcl, truncado },
  };
}
