const crypto = require("crypto");
const pool = require("../db/pool");
const tableModel = require("../models/tableModel");
MAX_SESSION_MINUTES = Number(process.env.CV_MAX_SESSION_MINUTES || 240);
const STALE_SESSION_MINUTES = Number(process.env.CV_STALE_MINUTES || 30);
const MAX_OCCUPANTS_PER_TABLE = Number(process.env.CV_MAX_OCCUPANTS || 50);

function formatDuration(totalSeconds) {
  const sec = Math.max(0, Number(totalSeconds) || 0);
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  if (mins === 0) return `${rem}s`;
  return `${mins}m ${rem}s`;
}

async function getWeeklyAnalytics() {
  const res = await pool.query(
    `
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
`,
    [process.env.APP_TIMEZONE || "Asia/Kolkata"],
  );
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
      activeGuests: tables.reduce(
        (acc, t) =>
          acc + (t.status === "OCCUPIED" ? Number(t.occupant_count || 0) : 0),
        0,
      ),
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
    res.redirect(
      "/tableReservation?msg=" + encodeURIComponent("Floor grid updated."),
    );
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
      updated = await tableModel.setTableState(tableId, {
        status,
        occupantCount,
      });
    } catch (e) {
      if (e.statusCode === 400)
        return res.redirect(
          "/tableReservation?msg=" + encodeURIComponent(e.message),
        );
      throw e;
    }
    if (!updated) {
      return res
        .status(404)
        .redirect(
          "/tableReservation?msg=" + encodeURIComponent("Table not found."),
        );
    }
    res.redirect(
      "/tableReservation?msg=" +
        encodeURIComponent(`${updated.table_code} set to ${updated.status}.`),
    );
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
      return res
        .status(404)
        .redirect(
          "/tableReservation?msg=" + encodeURIComponent("Table not found."),
        );
    }
    res.redirect(
      "/tableReservation?msg=" +
        encodeURIComponent(`${updated.table_code} updated (${action}).`),
    );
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

async function closeExpiredSessionIfStale(clientOrPool, tableRow) {
  const openSess = await clientOrPool.query(
    `SELECT id, started_at
     FROM public.table_occupancy_sessions
     WHERE table_id = $1 AND ended_at IS NULL
     ORDER BY started_at DESC
     LIMIT 1`,
    [tableRow.id],
  );

  if (openSess.rowCount === 0) return tableRow;

  const sess = openSess.rows[0];
  const ageMinutes = (Date.now() - new Date(sess.started_at).getTime()) / 60000;
  const idleMinutes = tableRow.updated_at
    ? (Date.now() - new Date(tableRow.updated_at).getTime()) / 60000
    : ageMinutes;

  if (
    ageMinutes >= MAX_SESSION_MINUTES ||
    idleMinutes >= STALE_SESSION_MINUTES
  ) {
    await clientOrPool.query(
      `UPDATE public.table_occupancy_sessions
       SET ended_at = now(),
           duration_seconds = GREATEST(1, EXTRACT(EPOCH FROM (now() - started_at))::int)
       WHERE id = $1 AND ended_at IS NULL`,
      [sess.id],
    );

    await clientOrPool.query(
      `UPDATE public.table_alerts
       SET is_resolved = true, resolved_at = now()
       WHERE table_id = $1 AND is_resolved = false`,
      [tableRow.id],
    );

    const resetRes = await clientOrPool.query(
      `UPDATE public.floor_tables
       SET status = 'FREE',
           occupant_count = 0,
           seated_at = NULL,
           needs_cleaning_since = NULL,
           waiter_acknowledged_at = NULL,
           updated_at = now()
       WHERE id = $1
       RETURNING id, status, occupant_count, capacity, updated_at`,
      [tableRow.id],
    );

    return (
      resetRes.rows[0] || { ...tableRow, status: "FREE", occupant_count: 0 }
    );
  }

  return tableRow;
}

const recentCameraReadings = new Map();
const MULTI_CAM_WINDOW_MS = 15000;

function mergeCameraReading(tableCode, cameraId, count) {
  const now = Date.now();
  const camKey = String(cameraId || "default_cam").trim() || "default_cam";
  const mapKey = `${tableCode}::${camKey}`;
  recentCameraReadings.set(mapKey, { tableCode, camKey, count, updatedAt: now });

  let mergedCount = count;
  let activeCameras = 0;
  for (const [k, entry] of recentCameraReadings.entries()) {
    if (now - entry.updatedAt > MULTI_CAM_WINDOW_MS) {
      recentCameraReadings.delete(k);
      continue;
    }
    if (entry.tableCode === tableCode) {
      activeCameras += 1;
      if (entry.count > mergedCount) {
        mergedCount = entry.count;
      }
    }
  }
  return { mergedCount, activeCameras, camKey };
}

async function ingestCvTelemetry(req, res, next) {
  try {
    if (!verifyCvSecret(req)) {
      return res.status(401).json({ error: "Invalid or missing CV secret." });
    }

    const { tableCode, occupantCount, cameraId } = req.body || {};
    const normalizedCode =
      typeof tableCode === "string" ? tableCode.trim() : "";

    if (
      !normalizedCode ||
      typeof occupantCount !== "number" ||
      !Number.isInteger(occupantCount) ||
      occupantCount < 0 ||
      occupantCount > MAX_OCCUPANTS_PER_TABLE
    ) {
      return res.status(400).json({
        error: `tableCode and integer occupantCount between 0 and ${MAX_OCCUPANTS_PER_TABLE} are required.`,
      });
    }

    const tRes = await pool.query(
      `SELECT id, status, occupant_count, capacity, seated_at, updated_at
       FROM public.floor_tables
       WHERE table_code = $1`,
      [normalizedCode],
    );
    if (tRes.rowCount === 0) {
      return res.status(404).json({ error: "Table not found." });
    }

    const row = tRes.rows[0];
    const { mergedCount, activeCameras, camKey } = mergeCameraReading(
      normalizedCode,
      cameraId,
      occupantCount,
    );
    let nextStatus = "FREE";
    if (mergedCount > 0) {
      nextStatus = "OCCUPIED";
    } else if (row.status === "OCCUPIED") {
      nextStatus = "NEEDS_CLEANING";
    } else {
      nextStatus = row.status;
    }

    const updated = await tableModel.setTableState(row.id, {
      status: nextStatus,
      occupantCount: mergedCount,
    });
    return res.json({
      ok: true,
      table: updated,
      telemetry: {
        cameraId: camKey,
        rawOccupantCount: occupantCount,
        mergedOccupantCount: mergedCount,
        activeCamerasInWindow: activeCameras,
      },
    });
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
