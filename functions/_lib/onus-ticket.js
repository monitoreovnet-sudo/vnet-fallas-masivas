// Guardado de las ONUs de un ticket (ticket_onus).
// Flujo 2 (SmartOLT solo): solo los datos de la ONU.
// Flujo 1 (archivo ya cruzado): guarda datos del cliente + el registro exacto (raw_json) y archivo_id.
import { normCedula, normSerial } from "./clientes.js";

const t = (v, n) => String(v ?? "").trim().slice(0, n) || null;

export function sentenciaOnuTicket(db, ticketId, o, ahora, archivoId = null) {
  const base = [
    ticketId, t(o.olt, 80), t(o.tarjeta, 30), t(o.puerto, 30),
    normSerial(o.serial) || null,
    t(String(o.cuenta ?? "").replace(/\D/g, ""), 20),
    normCedula(o.cedula), t(o.nombre, 200), t(o.estado, 40), t(o.direccion, 300), ahora,
  ];
  const c = o.cli && typeof o.cli === "object" ? o.cli : null;
  const rawJson = Array.isArray(o.raw) ? JSON.stringify(o.raw.map((x) => String(x ?? ""))) : null;

  if (!c && !rawJson) {
    return db.prepare(
      "INSERT INTO ticket_onus (ticket_id, olt, tarjeta, puerto, serial, cuenta, cedula, nombre, estado, direccion, creado_en) VALUES (?,?,?,?,?,?,?,?,?,?,?)"
    ).bind(...base);
  }

  const cli = c || {};
  const cuentaRaw = String(cli.cuenta ?? o.cuenta ?? "").trim();
  const cuenta = /^\d+$/.test(cuentaRaw) ? cuentaRaw.slice(0, 20) : (t(cuentaRaw, 40) || null);

  return db.prepare(
    `INSERT INTO ticket_onus (ticket_id, olt, tarjeta, puerto, serial, cuenta, cedula, nombre, estado, direccion, creado_en,
       cli_cuenta, cli_nombre, cli_cedula, cli_correo, cli_tel_casa, cli_tel_oficina, cli_direccion, cli_municipio, cli_parroquia, cli_sector,
       cli_estado_contrato, cli_sucursal, cli_estado_geo, cli_edificio, cli_oficina, archivo_id, raw_json, cruce_metodo, cruce_fecha)
     VALUES (?,?,?,?,?,?,?,?,?,?,?, ?,?,?,?,?,?,?,?,?,?, ?,?,?,?,?,?,?,?,?)`
  ).bind(
    ...base,
    cuenta,
    t(cli.nombre ?? o.nombre, 200),
    normCedula(cli.cedula) || t(cli.cedula, 20),
    t(cli.correo, 120),
    t(cli.tel_casa, 40),
    t(cli.tel_oficina, 40),
    t(cli.direccion ?? o.direccion, 300),
    t(cli.municipio, 80),
    t(cli.parroquia, 80),
    t(cli.sector, 120),
    t(cli.estado_contrato, 40),
    t(cli.sucursal, 60),
    t(cli.estado_geo, 80),
    t(cli.edificio, 150),
    t(cli.oficina, 120),
    archivoId || null,
    rawJson,
    "archivo_cruzado",
    ahora
  );
}