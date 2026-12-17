# Registro y Monitoreo de Fallas Masivas CDA (VNET)

Aplicación web para registrar, editar, solucionar, cerrar y auditar tickets de fallas masivas de red (estructura `Ticket → Oficina → OLT → Tarjeta → Puerto`), visualizar tableros operativos en tiempo real/TV, gestionar ventanas de mantenimiento y consultar clientes afectados (SmartOLT / archivos cruzados).

- **Frontend:** HTML/CSS/JS estático sin build en `public/` (Tabulator 6.7, Chart.js 4.4.4, html2canvas 1.4.1, jsPDF 2.5.1 locales en `public/vendor/`; SheetJS `xlsx` 0.18.5 vía CDN).
- **Backend:** Cloudflare Pages Functions en `functions/` (API REST bajo `/api/*`).
- **Base de datos:** Cloudflare D1 (`vnet_fallas_masivas`, binding `DB` en `wrangler.toml`).
- **Zona horaria:** Todas las fechas de negocio y bitácora se almacenan y comparan en hora de Caracas (`UTC-4`, formato `AAAA-MM-DDTHH:MM[:SS]` o `AAAA-MM-DD HH:MM:SS`).

---

## 1. Roles, Autenticación y Módulos Activos

- **Autenticación (`functions/_middleware.js`, `functions/_lib/auth.js`):**
  - Cookie `sesion` firmada con HMAC-SHA256 (`SESSION_SECRET`, 24 h). Contraseñas cifradas reversiblemente con AES-GCM (`password_cifrada`) para que el administrador pueda verlas en el panel.
  - Primer ingreso (`debe_cambiar_password = 1`): sesión limitada que solo permite `/api/auth/cambiar-password`, `/api/me` y `/api/auth/logout`.
  - **Acceso público (sin sesión):** solo lectura en la pestaña *Pizarra de Monitoreo* (`GET /api/lookups`, `/api/config-reportes`, `/api/consulta` con datos sensibles recortados, `/api/ventanas` solo conteo/fecha).
  - **Modo TV (`?tv=1`):** sondeo cada 60 s a `GET /api/cambios` (`sync_estado.version`) entre 05:45 y 00:15 (Caracas).
- **Roles (`usuarios.rol`):**
  - `analista`: Pizarra, Reporte Diario, Ciclo 2026.
  - `especialista`: lo anterior + Crear Ticket y Editar Ticket.
  - `supervisor`: lo anterior + Clientes Afectados, Consultar / Log (con edición tipo Excel).
  - `administrador`: acceso total + Usuarios, Catálogos, Generador de reportes, Repositorio de tickets y eliminación de tickets/registros.
- **Pestañas ocultas (`TABS_OCULTAS` en `public/app.js`) e interruptor (`functions/_lib/config-cruce.js`):**
  - `CRUCE_GRAFANA_ACTIVO = false`: desactiva el cruce automático contra Grafana y el mapa de clientes al crear/editar tickets. Se mantienen dos flujos al subir archivos en tickets: **Flujo 1** (archivo Excel/CSV ya cruzado, guarda datos del cliente + `raw_json` en `ticket_onus` y metadatos en `ticket_archivos_clientes`) y **Flujo 2** (CSV crudo de SmartOLT, llena puertos/afectados/ONUs sin datos de cliente).
  - Las pestañas `informe_general`, `informe_olt` y `clientes` (Repositorio de clientes / carga Grafana) están ocultas en `TABS_OCULTAS`, aunque sus endpoints siguen operativos.

---

## 2. Reglas de Negocio Clave

1. **Tipos de ubicación al crear ticket (`public/app.js`, `functions/api/tickets/index.js`):**
   - Tipo no técnico (`CENTRAL TELEFÓNICA`, `HERRAMIENTAS VNET`, `MERCADEO`, `PAGOS`) o `SOPORTE TÉCNICO` → `LÓGICO`: se asigna oficina especial y `olt/tarjeta/puerto/sector/edificio` quedan forzados a `"N/A"`.
   - `ENLACE`, `TRAMO`, `TRONCAL`: oficina especial homónima, N filas de OLT, ubicación en `sector`, resto `"N/A"`.
   - `OFICINA`: árbol `Oficina → OLT → Tarjeta (1..18 / Todas) → Puerto (1..16 / Todos)`.
2. **Edición y Solución/Cierre (`public/app.js`, `functions/api/tickets/[id]/`):**
   - **Cambio de campo:** `masivo.js` (campos de cabecera + `olt` y conteos propagados; `nro_clientes_afectados` se bloquea en masivo si hay varios puertos no agregados vía `_lib/afectados.js`) o `puertos.js` (registro puntual).
   - **Solución / Cierre (`solucion-cierre.js`):** campos vacíos no sobrescriben lo guardado. `fecha_cierre_cmr` cierra registros (`CERRADO`); sin cierre CMR pero con solución CMR o fechas CDA pasa a `RESUELTO` (excluyendo registros ya resueltos/cerrados si no se cierra). Sincroniza `fecha_solucion_cmr` ↔ `fecha_solucion_cda` si una falta.
   - **Tiempos en informes (`api/consulta.js`):** se calculan en vivo con `fecha_solucion_cmr` (o `ahora` si no existe) para semáforos (`<24h` VERDE, `<48h` AMARILLO, `<72h` NARANJA, `>=72h` ROJO) y plazos (`plazo_solucion_*`, `plazo_cierre_*`, `plazo_certificar_*`).
3. **Bitácora y Auditoría:** todo cambio se registra en `ticket_log`; eliminaciones administrativas (con re-validación de contraseña) se registran en `tickets_eliminados` / `registros_eliminados`. Los triggers de `migration_052` incrementan `sync_estado.version` ante cambios en `tickets`, `ticket_puertos` u `oficinas`.

---

## 3. Estructura de Base de Datos (D1) y Migraciones

- **Esquema base y semillas:**
  - `schema.sql`: tablas principales (`oficinas`, `olts`, `catalogo_categorias`, `catalogo_afectaciones`, `catalogo_comentarios`, `catalogo_unidades_resolutorias`, `catalogo_estados_ticket`, `catalogo_estados_puerto`, `usuarios`, `tickets`, `ticket_puertos`, `ticket_log`, `tickets_eliminados`, `registros_eliminados`, `config_reportes`). *(Nota: tablas posteriores de cruces, ventanas, sectores, listas, archivos de clientes y `sync_estado` están en las migraciones `025`–`053`).*
  - `seed_oficinas.sql`, `seed_olts.sql`, `seed_catalogos.sql`: carga inicial de oficinas reales/especiales, OLTs y catálogos.
- **Migraciones (`migration_001` a `migration_053` en raíz):**
  - `001`–`026`: estructura de puertos, oficinas especiales (`LÓGICO`, `ENLACE`, `TRAMO`, `TRONCAL`), renombre CRM→CMR, usuarios/roles/cifrado AES-GCM, estado `RESUELTO`, `fecha_falla`, `causa_falla`/`correctivo`, `config_reportes`, relaciones M:N (`afectacion_categorias`, `comentario_categorias`), listado oficial de OLTs. *(Nota: `006` tiene un carácter `y` erróneo en la línea 1; faltan `014` y `046`).*
  - `027`–`034`, `036`, `039`–`040`, `042`–`045`, `047`–`051`: módulo SmartOLT × Grafana (`parametros_cruce`, `cargas_base`, `clientes_base`, tablas por sucursal `cb_*` / `sucursal_tablas`, `cola_cargas`/`cola_grafana`, `auditorias`, `auditoria_onus`, `ticket_auditoria`, `alertas_no_reportadas`, `olt_equivalencias`, `olt_sucursal`, `ticket_onus`, `clientes_olt`, `olt_conteo`, `uso_d1`, `ticket_clientes_conteo`, `ticket_listas_clientes`/`ticket_lista_filas`, `debe_cambiar_password`). *(`044` agrupa `042+043`).*
  - `035`: tablas `ventanas_carga` y `ventanas`.
  - `037`: tabla `oficina_sectores` (sectores por sucursal).
  - `038`, `053`: `ticket_puertos.ubicacion`, `ticket_onus` y `ticket_archivos_clientes` (archivo original + `raw_json` + columnas geo/edificio/oficina).
  - `041`: ajuste y triggers de hora Caracas (`UTC-4`).
  - `052`: tabla `sync_estado` y 9 triggers para sondeo de Pizarra TV.

---

## 4. Mapa Completo de Carpetas y Archivos

### Raíz (`/`)
| Archivo | Qué hace |
| :--- | :--- |
| `.github/workflows/grafana-noche.yml` | Workflow de GitHub Actions que automatiza el procesamiento nocturno de la cola de Grafana (ejecuta `/api/clientes/cola/procesar` usando `CRON_TOKEN`). |
| `package.json` / `package-lock.json` | Scripts de Wrangler (`dev`, `deploy`, `db:create`, `db:schema`, `db:seed`) y dependencia `wrangler`. |
| `wrangler.toml` | Configura Pages (`public/`) y binding D1 (`DB` → `vnet_fallas_masivas`). |
| `adaptar_base.py` | Script Python (`pandas`/`openpyxl`) para limpiar y normalizar Excels/CSVs históricos antes de importarlos en Repositorio. *(Nota: aún referencia `"SOPORTE TÉCNICO PERO NO APLICA"` previo a `migration_031`).* |
| `.gitignore` | Ignora `node_modules/`, `.wrangler/`, `.dev.vars`. |

### Frontend (`public/`)
| Archivo | Qué hace |
| :--- | :--- |
| `public/index.html` | HTML completo de la SPA: login, cambio de contraseña, navegación por grupos/pestañas, vistas de todas las secciones, modales (`modal_smo`, `modal_mcs`, `modal_ventanas`, `modal_clave`) y scripts (`xlsx` CDN + `vendor/` + `app.js` + `clientes.js`). |
| `public/styles.css` | Estilos globales ATC, diseño `.dash-v2` full-bleed para Pizarra/Reporte/Ciclo, estilos Tabulator/modales, impresión y media queries responsive. |
| `public/app.js` | Lógica principal: auth/roles/TV, helper `apiGet`/`apiSend` (anti-doble-clic), parseo de hora (`mejorarFechaHora`), Crear Ticket (árbol, sectores, SmartOLT/archivo cruzado, aviso duplicado), Editar Ticket (escenarios 1/2/4/5, enlace/tramo/troncal, SmartOLT), Pizarra/Reporte/Ciclo (filtros cascada multiselección, Chart.js + fallback HTML, tabla dinámica configurable, plazos `d h m`/`[h]:mm`, menú contextual de fila, exportar CSV/XLSX/PDF), Consultar/Log (Tabulator editable tipo Excel, borrado admin, modal log+clientes), Admin (usuarios, catálogos M:N, generador de reportes), Repositorio de tickets y Ventanas de mantenimiento. |
| `public/clientes.js` | Parseo Grafana/SmartOLT (`cliParsearBase`, `cliParsearAuditoria`), UI de carga Grafana directa/cola nocturna y auditorías SmartOLT (tab `clientes`), Informe 1 `Clientes Afectados` (`cca_*` + tablero dominó con carga por clic derecho + Tabulator/exportación respetando formato original `raw`), Informe 2 (`ig_*`), Clientes por OLT (`co_*`) y Plan B (`tl_*`). |
| `public/assets/*` | Logos (`atc-logo.png`, `vnet-logo.png`), títulos PNG (`titulo-pizarra.png`, `titulo-reporte.png`) y favicons. |
| `public/vendor/*` | Copias locales de `chart.umd.min.js`, `chartjs-plugin-datalabels.min.js`, `html2canvas.min.js`, `jspdf.umd.min.js`, `tabulator.min.js`, `tabulator.min.css`. |

### Middleware y Librerías Backend (`functions/` y `functions/_lib/`)
| Archivo | Qué hace |
| :--- | :--- |
| `functions/_middleware.js` | CORS, validación de cookie de sesión, acceso público limitado a Pizarra (`RUTAS_PUBLICAS_GET`), excepción `CRON_TOKEN`, bloqueo de sesión limitada, cabecera `Server-Timing` y log `[lento]` (>5 s). |
| `_lib/helpers.js` | Respuestas JSON, lectura de usuario actual (`currentUserEmail`, `getCurrentUser`, `requireRole`, `requireAdmin`), `logCambio`, `nowIso` (Caracas). |
| `_lib/auth.js` | Cifrado/descifrado AES-GCM de contraseñas, validación de contraseña nueva, tokens HMAC-SHA256 de sesión, edición Excel y ticket duplicado, cookies. |
| `_lib/confirmar.js` | `confirmarAdminConClave`: verifica rol admin + contraseña actual antes de borrados masivos. |
| `_lib/afectados.js` | Regla `afectadosBloqueado`: prohíbe editar `nro_clientes_afectados` en masivo cuando hay varios puertos individuales. |
| `_lib/catalogos.js` | Lista blanca `CATALOGOS` y tabla puente M:N `ENLACES` para CRUD en `/api/admin/catalogos/*`. |
| `_lib/campos-reportes.js` | Inspecciona esquema real de D1 (`PRAGMA table_info`) + `CAMPOS_CALCULADOS` para el Generador de reportes y `?extras=` en `consulta.js`. |
| `_lib/config-reportes.js` | Valida y sanea la configuración JSON de columnas por informe (`piz`, `rep`, `cic`). |
| `_lib/config-cruce.js` | Interruptor maestro `CRUCE_GRAFANA_ACTIVO = false`. |
| `_lib/cron.js` | Verificación en tiempo constante de `Authorization: Bearer <CRON_TOKEN>`. |
| `_lib/clientes.js` | `ROLES_CLIENTES`, normalización de sucursales, seriales (incl. notación científica), cédulas, nombres, sectores y armado de filas para D1. |
| `_lib/sucursal.js` | Creación/consulta de tablas por sucursal (`cb_*`) y mapeo `olt_sucursal` (`contextoSucursales`). |
| `_lib/carga-grafana.js` | `aplicarLote` (diff por cuenta), `cerrarCarga` (bajas con umbral 30%/500) y descompresión `gunzipJson`. |
| `_lib/cola-noche.js` | Cálculo de cupo diario nocturno (`TOPE_NOCHE = 60.000`) respetando margen D1. |
| `_lib/uso-d1.js` | Control de cuota gratuita D1 (`TOPE_DIA` 80k escrituras, `LECT_SUAVE` 2M / `LECT_DURO` 3M lecturas) y registro en `uso_d1`. |
| `_lib/cruce.js` | Cascada de cruce SmartOLT ↔ Grafana (`serial`, `contact`, `cuenta_en_name`, `cedula_en_name`, `nombre`), clasificación ONU y frescura de base. |
| `_lib/asociacion.js` | Asocia auditorías ↔ tickets por puerto/vigencia (`ticket_auditoria`), marca `caida_previa`, genera `alertas_no_reportadas` y recalcula `ticket_clientes_conteo`. |
| `_lib/clientes-ticket.js` | Añade `clientes_falla` y `clientes_sin_luz` a `/api/consulta` leyendo `ticket_clientes_conteo`. |
| `_lib/consulta-clientes.js` | Consulta unificada de clientes afectados (combina `ticket_onus` y `auditoria_onus` vigentes + `ticket_archivos_clientes` / `raw_json`). |
| `_lib/onus-ticket.js` | Genera `INSERT` en `ticket_onus` tanto para SmartOLT solo (Flujo 2) como para archivo ya cruzado (Flujo 1). |
| `_lib/cruce-ticket.js` | Cruce por tandas de `ticket_onus` pendientes contra Grafana dentro de `ventana_ticket_grafana_dias`. |
| `_lib/frescura.js` | Semáforo de antigüedad de bases Grafana por sucursal con tickets activos. |
| `_lib/mapa-clientes.js` | Actualiza `clientes_olt` y contadores `olt_conteo` de forma incremental. |
| `_lib/informe2.js` | Consultas jerárquicas Oficina → OLT → Clientes para Informe 2 y Clientes por OLT. |

### Endpoints API (`functions/api/`)
- **Generales:**
  - `api/me.js` (`GET` usuario/sesión), `api/cambios.js` (`GET` huella `sync_estado`), `api/lookups.js` (`GET` catálogos/sectores/olt_oficina; `POST` OLTs por oficina), `api/config-reportes.js` (`GET` config informes), `api/consulta.js` (`GET` filas planas de tickets+puertos, cálculos en vivo, filtros múltiples, `?extras=`, recorte público), `api/consulta-editar.js` (`POST` edición masiva tipo Excel con token temporal).
- **`api/auth/`:** `login.js`, `logout.js`, `cambiar-password.js`, `verificar-edicion.js`, `verificar-duplicado.js`.
- **`api/admin/`:**
  - `campos-reportes.js` (`GET`), `config-reportes.js` (`PUT`/`DELETE`), `importar.js` (`POST` importación masiva por lotes con opción reemplazar), `eliminar-tickets.js` (`POST` borrado completo con clave), `eliminar-registros.js` (`POST` borrado puntual con clave).
  - `catalogos/[tabla].js` (`GET`/`POST`), `catalogos/[tabla]/[id].js` (`PATCH`/`DELETE`).
  - `usuarios/index.js` (`GET`/`POST`), `usuarios/[id].js` (`PATCH`/`DELETE`).
- **`api/tickets/`:**
  - `index.js` (`GET` listar / `POST` crear o agregar registros a ticket existente + ONUs/archivo cruzado), `existe.js` (`GET` verifica duplicado), `[id].js` (`GET` detalle ticket + puertos).
  - `[id]/masivo.js` (`PATCH`), `[id]/puertos.js` (`PATCH`), `[id]/editar.js` (`PATCH` cabecera), `[id]/solucion-cierre.js` (`POST` solución/cierre masivo o puntual), `[id]/resolver.js` (`POST` legado solución), `[id]/cerrar.js` (`POST` legado cierre), `[id]/smartolt.js` (`POST` agrega/actualiza puertos y ONUs/archivo cruzado), `[id]/cruzar.js` (`POST` cruce Grafana, desactivado por interruptor), `[id]/clientes.js` (`GET` clientes por auditoría), `[id]/onus.js` (`GET` ONUs guardadas en ticket), `[id]/log.js` (`GET` historial).
- **`api/ventanas/`:** `index.js` (`GET` resumen/lista, `POST` reemplazo desde Excel), `archivo.js` (`GET` descarga Excel original).
- **`api/clientes/` (solo admin y supervisor):**
  - Generales: `afectados.js`, `auditorias.js`, `bases.js`, `cruce-tickets.js`, `frescura.js`, `informe2.js`, `tickets-activos.js`, `uso-hoy.js`.
  - `alertas/`: `index.js`, `descartar.js`.
  - `auditoria/`: `iniciar.js`, `lote.js`, `finalizar.js`, `abortar.js`, `existentes.js`, `recruzar.js`.
  - `carga/`: `iniciar.js`, `lote.js`, `finalizar.js`, `abortar.js`, `purgar.js`.
  - `clientes-olt/`: `opciones.js`, `lista.js`, `actualizar.js`.
  - `cola/`: `subir.js`, `encolar.js`, `estado.js`, `procesar.js`, `accion.js`.
  - `mapa/`: `lote.js` (desactivado por interruptor).
  - `ticket-lista/`: `info.js`, `lote.js`, `finalizar.js`, `ver.js`.

---

## 5. Desarrollo y Despliegue

- **Local:** ejecutar `npm install` (genera `node_modules/`) y luego `npm run dev` (levanta Cloudflare Pages + D1 local en `http://localhost:8788`).
- **Variables/Secretos requeridos:**
  - En Cloudflare / `.dev.vars`: `SESSION_SECRET` (clave HMAC/AES) y opcionalmente `CRON_TOKEN` (para `/api/clientes/cola/procesar`).
  - En GitHub Actions (Secrets del repositorio): los utilizados por `.github/workflows/grafana-noche.yml` (como `CRON_TOKEN`).
- **Despliegue:** `git push` a la rama conectada en Cloudflare Pages o `npm run deploy`.