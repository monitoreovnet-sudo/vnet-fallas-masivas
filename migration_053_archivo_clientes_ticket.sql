-- Migración 053: conserva el archivo de clientes tal cual como se subió (columnas + filas en texto)
-- y agrega Estado geográfico, Edificio y Oficina a ticket_onus.
--
--   npx wrangler d1 execute vnet_fallas_masivas --remote --file=./migration_053_archivo_clientes_ticket.sql

CREATE TABLE IF NOT EXISTS ticket_archivos_clientes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id INTEGER NOT NULL,
  nombre_archivo TEXT NOT NULL,
  formato TEXT NOT NULL DEFAULT 'xlsx',
  hoja_nombre TEXT,
  columnas_json TEXT NOT NULL,
  total_filas INTEGER NOT NULL DEFAULT 0,
  subido_por TEXT,
  subido_en TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tac_ticket ON ticket_archivos_clientes(ticket_id);

ALTER TABLE ticket_onus ADD COLUMN cli_estado_geo TEXT;
ALTER TABLE ticket_onus ADD COLUMN cli_edificio TEXT;
ALTER TABLE ticket_onus ADD COLUMN cli_oficina TEXT;
ALTER TABLE ticket_onus ADD COLUMN archivo_id INTEGER;
ALTER TABLE ticket_onus ADD COLUMN raw_json TEXT;

CREATE INDEX IF NOT EXISTS idx_ticket_onus_ticket ON ticket_onus(ticket_id);