const crypto = require("crypto");
const pool = require("../db/pool");
const tableModel = require("../models/tableModel");

function formatDuration(totalSeconds) {
const sec = Math.max(0, Number(totalSeconds) || 0);
const mins = Math.floor(sec / 60);
const rem = sec % 60;
if (mins === 0) return `${rem}s`;
return `${mins}m ${rem}s`;
}

async function getWeeklyAnalytics() {
const res = await pool.query(`
SELECT
  TO_CHAR(started_at AT TIME ZONE COALESCE($1, 'Asia/Kolkata'), 'Dy') AS day_name,
  EXTRACT(ISODOW FROM started_at AT TIME ZONE COALESCE($1, 'Asia/Kolkata'))::int AS iso_dow,
  EXTRACT(HOUR FROM started_at AT TIME ZONE COALESCE($1, 'Asia/Kolkata'))::int AS hour_of_day,
  COUNT(*)::int AS session_count,
  ROUND(AVG(COALESCE(duration_seconds, 0)) / 60.0, 1) AS avg_minutes,
  COALESCE(SUM(peak_guests), 0)::int AS total_guests
FROM public.table_occupancy_sessions
WHERE started_at >= NOW() - INTERVAL '7 days'
GROUP BY 1, 2, 3
ORDER BY session_count DESC, iso_dow ASC, hour_of_day ASC
LIMIT 10
`, [process.env.APP_TIMEZONE || "Asia/Kolkata"]);
return res.rows;
}

async function showTableReservation(req, res, next) {
try {
const activeAlerts = await tableModel.evaluateTimersAndAlerts();
const tables = await tableModel.getAllTables();
const prediction = await tableModel.getNextFreePrediction(tables);
const weeklyPeak = await getWeeklyAnalytics();

const firstTable = tables[0] || {};
const layout = {
  tableCount: tables.length || 5,
  rows: firstTable.layout_rows || 2,
  cols: firstTable.layout_cols || 3,
  defaultCapacity: firstTable.capacity || 4,
  cameraSource: firstTable.camera_source || "virtual-cam-1",
};

const stats = {
  freeCount: tables.filter((t) => t.status === "FREE").length,
  occupiedCount: tables.filter((t) => t.status === "OCCUPIED").length,
  cleaningCount: tables.filter((t) => t.status === "NEEDS_CLEANING").length,
  activeGuests: tables.reduce((acc, t) => acc + (t.status === "OCCUPIED" ? Number(t.occupant_count || 0) : 0), 0),
};

res.render("tableReservation", {
  title: "Table Occupancy & Floor Control",
  tables,
  activeAlerts,
  prediction,
  weeklyPeak,
  layout,
  stats,
  formatDuration,
  flashMessage: req.query.msg || null,
});
} catch (err) {
next(err);
}
}

async function createGridLayout(req, res, next) {
try {
const { tableCount, rows, cols, defaultCapacity, cameraSource } = req.body;
await tableModel.generateGridLayout({
  tableCount,
  rows,
  cols,
  defaultCapacity,
  cameraSource: (cameraSource || "virtual-cam-1").trim(),
});
res.redirect("/tableReservation?msg=" + encodeURIComponent("Floor grid updated."));
} catch (err) {
next(err);
}
}

async function simulateTableState(req, res, next) {
try {
const tableId = Number(req.params.id);
const { status, occupantCount } = req.body;
let updated;
    try {
      updated = await tableModel.setTableState(tableId, { status, occupantCount });
    } catch (e) {
      if (e.statusCode === 400) return res.redirect("/tableReservation?msg=" + encodeURIComponent(e.message));
      throw e;
    }
if (!updated) {
  return res.status(404).redirect("/tableReservation?msg=" + encodeURIComponent("Table not found."));
}
res.redirect("/tableReservation?msg=" + encodeURIComponent(`${updated.table_code} set to ${updated.status}.`));
} catch (err) {
next(err);
}
}

async function acknowledgeTableAction(req, res, next) {
try {
const tableId = Number(req.params.id);
const { action } = req.body;
const updated = await tableModel.acknowledgeTable(tableId, action);
if (!updated) {
  return res.status(404).redirect("/tableReservation?msg=" + encodeURIComponent("Table not found."));
}
res.redirect("/tableReservation?msg=" + encodeURIComponent(`${updated.table_code} updated (${action}).`));
} catch (err) {
next(err);
}
}

function verifyCvSecret(req) {
const expected = process.env.CV_API_SECRET;
if (!expected) return false;
const provided = String(req.headers["x-cv-secret"] || "");
const a = Buffer.from(provided);
const b = Buffer.from(expected);
if (a.length !== b.length || a.length === 0) return false;
return crypto.timingSafeEqual(a, b);
}

async function ingestCvTelemetry(req, res, next) {
try {
if (!verifyCvSecret(req)) {
  return res.status(401).json({ error: "Invalid or missing CV secret." });
}
const { tableCode, occupantCount } = req.body || {};
if (!tableCode || typeof occupantCount !== "number" || occupantCount < 0) {
  return res.status(400).json({ error: "tableCode and non-negative numeric occupantCount are required." });
}

const tRes = await pool.query(`SELECT id, status FROM public.floor_tables WHERE table_code = $1`, [String(tableCode).trim()]);
if (tRes.rowCount === 0) {
  return res.status(404).json({ error: "Table not found." });
}

const row = tRes.rows[0];
let nextStatus = "FREE";
if (occupantCount > 0) {
  nextStatus = "OCCUPIED";
} else if (row.status === "OCCUPIED") {
  nextStatus = "NEEDS_CLEANING";
} else {
  nextStatus = row.status;
}

const updated = await tableModel.setTableState(row.id, { status: nextStatus, occupantCount });
return res.json({ ok: true, table: updated });
} catch (err) {
next(err);
}
}

module.exports = {
showTableReservation,
createGridLayout,
simulateTableState,
acknowledgeTableAction,
ingestCvTelemetry,
};
