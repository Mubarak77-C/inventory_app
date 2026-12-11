const pool = require("../db/pool");

const UNSERVED_ALERT_SECONDS = Number(
  process.env.UNSERVED_ALERT_SECONDS || 300,
);
const MAX_SESSION_MINUTES = Number(process.env.CV_MAX_SESSION_MINUTES || 240);
const STALE_SESSION_MINUTES = Number(process.env.CV_STALE_MINUTES || 30);
async function getAllTables() {
  const { rows } = await pool.query(
    `
SELECT
  t.*,
  CASE
    WHEN t.status = 'OCCUPIED' AND t.seated_at IS NOT NULL
    THEN GREATEST(0, EXTRACT(EPOCH FROM (NOW() - t.seated_at)))::int
    ELSE 0
  END AS seated_seconds,
  CASE
    WHEN t.status = 'NEEDS_CLEANING' AND t.needs_cleaning_since IS NOT NULL
    THEN GREATEST(0, EXTRACT(EPOCH FROM (NOW() - t.needs_cleaning_since)))::int
    ELSE 0
  END AS cleaning_seconds,
  CASE
    WHEN t.status = 'OCCUPIED' AND t.seated_at IS NOT NULL AND t.waiter_acknowledged_at IS NULL
         AND EXTRACT(EPOCH FROM (NOW() - t.seated_at)) >= $1
    THEN TRUE
    ELSE FALSE
  END AS is_unserved_5min
FROM public.floor_tables t
ORDER BY t.grid_row ASC, t.grid_col ASC, t.id ASC
`,
    [UNSERVED_ALERT_SECONDS],
  );
  return rows;
}

async function generateGridLayout({
  tableCount,
  rows,
  cols,
  defaultCapacity = 4,
  cameraSource = "virtual-cam-1",
}) {
  const count = Math.max(1, Math.min(60, Number(tableCount) || 5));
  const gridRows = Math.max(1, Math.min(12, Number(rows) || 2));
  const gridCols = Math.max(1, Math.min(12, Number(cols) || 3));
  const capacity = Math.max(1, Math.min(20, Number(defaultCapacity) || 4));

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (!forceReset) {
      const busyRes = await client.query(`
        SELECT
          COUNT(*) FILTER (WHERE status <> 'FREE') AS active_tables,
          (SELECT COUNT(*) FROM public.table_alerts WHERE is_resolved = FALSE) AS open_alerts
        FROM public.floor_tables
      `);
      const activeTables = Number(busyRes.rows[0]?.active_tables || 0);
      const openAlerts = Number(busyRes.rows[0]?.open_alerts || 0);
      if (activeTables > 0 || openAlerts > 0) {
        await client.query("ROLLBACK");
        const err = new Error(`Cannot rebuild grid: ${activeTables} table(s) occupied/cleaning and ${openAlerts} alert(s) active. Clear/free tables first or check Force Reset.`);
        err.statusCode = 409;
        throw err;
      }
    }
    await client.query(`
      UPDATE public.table_occupancy_sessions
      SET ended_at = NOW(),
          duration_seconds = GREATEST(0, EXTRACT(EPOCH FROM (NOW() - started_at))::int)
      WHERE ended_at IS NULL
    `);
    await client.query(`
      UPDATE public.table_alerts
      SET is_resolved = TRUE, resolved_at = NOW()
      WHERE is_resolved = FALSE
    `);
    await client.query(
      "DELETE FROM public.table_alerts WHERE is_resolved = FALSE",
    );
    await client.query("DELETE FROM public.floor_tables");

    for (let i = 0; i < count; i++) {
      const code = `T${i + 1}`;
      const r = Math.floor(i / gridCols) + 1;
      const c = (i % gridCols) + 1;
      const zoneW = Number((1 / Math.max(gridCols, 2)).toFixed(3));
      const zoneH = Number((1 / Math.max(gridRows, 2)).toFixed(3));
      const zoneX = Number(
        Math.min(0.85, ((i % gridCols) / Math.max(gridCols, 1)) * 0.85).toFixed(
          3,
        ),
      );
      const zoneY = Number(
        Math.min(
          0.85,
          (Math.floor(i / gridCols) / Math.max(gridRows, 1)) * 0.85,
        ).toFixed(3),
      );

      await client.query(
        `
      INSERT INTO public.floor_tables (
        table_code, display_name, grid_row, grid_col,
        layout_rows, layout_cols, capacity, status, occupant_count,
        camera_source, camera_zone
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, 'FREE', 0, $8, $9::jsonb)
    `,
        [
          code,
          `Table ${i + 1}`,
          r,
          c,
          gridRows,
          gridCols,
          capacity,
          cameraSource,
          JSON.stringify({ x: zoneX, y: zoneY, w: zoneW, h: zoneH }),
        ],
      );
    }

    await client.query("COMMIT");
    return { count, gridRows, gridCols };
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function ensureActiveAlert(client, tableId, alertType, message) {
  const existing = await client.query(
    `SELECT id FROM public.table_alerts WHERE table_id = $1 AND alert_type = $2 AND is_resolved = FALSE LIMIT 1`,
    [tableId, alertType],
  );
  if (existing.rowCount === 0) {
    await client.query(
      `INSERT INTO public.table_alerts (table_id, alert_type, message) VALUES ($1, $2, $3)`,
      [tableId, alertType, message],
    );
  }
}

async function resolveAlerts(client, tableId, alertTypes = []) {
  if (alertTypes.length === 0) {
    await client.query(
      `UPDATE public.table_alerts SET is_resolved = TRUE, resolved_at = NOW() WHERE table_id = $1 AND is_resolved = FALSE`,
      [tableId],
    );
  } else {
    await client.query(
      `UPDATE public.table_alerts SET is_resolved = TRUE, resolved_at = NOW() WHERE table_id = $1 AND alert_type = ANY($2::text[]) AND is_resolved = FALSE`,
      [tableId, alertTypes],
    );
  }
}

async function setTableState(tableId, { status, occupantCount = 0 }) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const curRes = await client.query(
      `SELECT * FROM public.floor_tables WHERE id = $1 FOR UPDATE`,
      [tableId],
    );
    if (curRes.rowCount === 0) {
      await client.query("ROLLBACK");
      return null;
    }
    const table = curRes.rows[0];
    const nextStatus = ["FREE", "OCCUPIED", "NEEDS_CLEANING"].includes(status)
      ? status
      : "FREE";
    const rawGuests = Math.max(1, Number(occupantCount) || 1);
    const maxAllowed = Number(table.capacity || 4) + 2;
    if (nextStatus === "OCCUPIED" && rawGuests > maxAllowed) {
      await client.query("ROLLBACK");
      const err = new Error(
        `${table.table_code} max capacity is ${table.capacity} (+2 extra chairs = ${maxAllowed}). Merge an adjacent table for ${rawGuests} guests.`,
      );
      err.statusCode = 400;
      throw err;
    }
    const guests = nextStatus === "OCCUPIED" ? rawGuests : 0;

    if (nextStatus === "OCCUPIED") {
      const seatedAt =
        table.status === "OCCUPIED" && table.seated_at
          ? table.seated_at
          : new Date();
      const ackAt =
        table.status === "OCCUPIED" ? table.waiter_acknowledged_at : null;

      await client.query(
        `
      UPDATE public.floor_tables
      SET status = 'OCCUPIED',
          occupant_count = $2,
          seated_at = $3,
          waiter_acknowledged_at = $4,
          needs_cleaning_since = NULL,
          updated_at = NOW()
      WHERE id = $1
    `,
        [tableId, guests, seatedAt, ackAt],
      );

      const openSessionRes = await client.query(
        "SELECT id FROM public.table_occupancy_sessions WHERE table_id = $1 AND ended_at IS NULL LIMIT 1",
        [tableId],
      );

      if (table.status !== "OCCUPIED" && openSessionRes.rowCount === 0) {
        await client.query(
          `
        INSERT INTO public.table_occupancy_sessions (table_id, started_at, peak_guests)
        VALUES ($1, $2, $3)
      `,
          [tableId, seatedAt, guests],
        );
      } else {
        await client.query(
          `
        UPDATE public.table_occupancy_sessions
        SET peak_guests = GREATEST(peak_guests, $2)
        WHERE table_id = $1 AND ended_at IS NULL
      `,
          [tableId, guests],
        );
      }
      await resolveAlerts(client, tableId, ["NEEDS_CLEANING"]);
    } else if (nextStatus === "NEEDS_CLEANING") {
      const cleaningSince =
        table.status === "NEEDS_CLEANING" && table.needs_cleaning_since
          ? table.needs_cleaning_since
          : new Date();

      await client.query(
        `
      UPDATE public.floor_tables
      SET status = 'NEEDS_CLEANING',
          occupant_count = 0,
          needs_cleaning_since = $2,
          updated_at = NOW()
      WHERE id = $1
    `,
        [tableId, cleaningSince],
      );

      if (table.status === "OCCUPIED" && table.seated_at) {
        await client.query(
          `
        UPDATE public.table_occupancy_sessions
        SET ended_at = NOW(),
            duration_seconds = GREATEST(1, EXTRACT(EPOCH FROM (NOW() - started_at)))::int
        WHERE table_id = $1 AND ended_at IS NULL
      `,
          [tableId],
        );
      }

      await ensureActiveAlert(
        client,
        tableId,
        "NEEDS_CLEANING",
        `${table.table_code} is empty and needs cleaning before next guests.`,
      );
    } else {
      await client.query(
        `
      UPDATE public.floor_tables
      SET status = 'FREE',
          occupant_count = 0,
          seated_at = NULL,
          waiter_acknowledged_at = NULL,
          needs_cleaning_since = NULL,
          updated_at = NOW()
      WHERE id = $1
    `,
        [tableId],
      );

      await client.query(
        `
      UPDATE public.table_occupancy_sessions
      SET ended_at = COALESCE(ended_at, NOW()),
          duration_seconds = COALESCE(duration_seconds, GREATEST(1, EXTRACT(EPOCH FROM (NOW() - started_at)))::int),
          cleaned_at = NOW()
      WHERE table_id = $1 AND (ended_at IS NULL OR cleaned_at IS NULL)
    `,
        [tableId],
      );

      await resolveAlerts(client, tableId);
    }

    await client.query("COMMIT");
    const updated = await pool.query(
      `SELECT * FROM public.floor_tables WHERE id = $1`,
      [tableId],
    );
    return updated.rows[0];
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function acknowledgeTable(tableId, action) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const res = await client.query(
      `SELECT * FROM public.floor_tables WHERE id = $1 FOR UPDATE`,
      [tableId],
    );
    if (res.rowCount === 0) {
      await client.query("ROLLBACK");
      return null;
    }
    const table = res.rows[0];

    if (action === "serve") {
      await client.query(
        `UPDATE public.floor_tables SET waiter_acknowledged_at = NOW(), updated_at = NOW() WHERE id = $1`,
        [tableId],
      );
      await client.query(
        `UPDATE public.table_occupancy_sessions SET waiter_served_at = COALESCE(waiter_served_at, NOW()) WHERE table_id = $1 AND ended_at IS NULL`,
        [tableId],
      );
      await resolveAlerts(client, tableId, ["UNSERVED_5MIN"]);
    } else if (action === "clean" || action === "free") {
      await client.query("COMMIT");
      return await setTableState(tableId, { status: "FREE", occupantCount: 0 });
    }

    await client.query("COMMIT");
    return (
      await pool.query(`SELECT * FROM public.floor_tables WHERE id = $1`, [
        tableId,
      ])
    ).rows[0];
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function evaluateTimersAndAlerts() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const expired = await client.query(
      `
    SELECT id, table_code, seated_at, updated_at
    FROM public.floor_tables
    WHERE status = 'OCCUPIED'
      AND seated_at IS NOT NULL
      AND (
        EXTRACT(EPOCH FROM (NOW() - seated_at)) >= ($1 * 60)
        OR EXTRACT(EPOCH FROM (NOW() - updated_at)) >= ($2 * 60)
      )
  `,
      [MAX_SESSION_MINUTES, STALE_SESSION_MINUTES],
    );

    for (const row of expired.rows) {
      await client.query(
        `
      UPDATE public.table_occupancy_sessions
      SET ended_at = NOW(),
          duration_seconds = GREATEST(1, EXTRACT(EPOCH FROM (NOW() - started_at))::int)
      WHERE table_id = $1 AND ended_at IS NULL
    `,
        [row.id],
      );

      await resolveAlerts(client, row.id, []);

      await client.query(
        `
      UPDATE public.floor_tables
      SET status = 'FREE',
          occupant_count = 0,
          seated_at = NULL,
          needs_cleaning_since = NULL,
          waiter_acknowledged_at = NULL,
          updated_at = NOW()
      WHERE id = $1
    `,
        [row.id],
      );
    }

    const overdue = await client.query(
      `
    SELECT id, table_code, seated_at
    FROM public.floor_tables
    WHERE status = 'OCCUPIED'
      AND seated_at IS NOT NULL
      AND waiter_acknowledged_at IS NULL
      AND EXTRACT(EPOCH FROM (NOW() - seated_at)) >= $1
  `,
      [UNSERVED_ALERT_SECONDS],
    );

    for (const row of overdue.rows) {
      await ensureActiveAlert(
        client,
        row.id,
        "UNSERVED_5MIN",
        `${row.table_code} has been seated for 5+ minutes without waiter service.`,
      );
    }

    const emptyUncleaned = await client.query(
      `
    SELECT id, table_code
    FROM public.floor_tables
    WHERE status = 'NEEDS_CLEANING'
  `,
    );
    for (const row of emptyUncleaned.rows) {
      await ensureActiveAlert(
        client,
        row.id,
        "NEEDS_CLEANING",
        `${row.table_code} is empty and needs cleaning.`,
      );
    }

    await client.query("COMMIT");

    const alertsRes = await pool.query(
      `
    SELECT a.*, t.table_code, t.display_name
    FROM public.table_alerts a
    JOIN public.floor_tables t ON t.id = a.table_id
    WHERE a.is_resolved = FALSE
    ORDER BY a.created_at DESC
  `,
    );
    return alertsRes.rows;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

async function getNextFreePrediction(tables) {
  const avgRes = await pool.query(`
SELECT COALESCE(AVG(duration_seconds), 2700)::int AS avg_seconds
FROM public.table_occupancy_sessions
WHERE duration_seconds IS NOT NULL AND duration_seconds > 30
`);
  const avgTurnSeconds = avgRes.rows[0]?.avg_seconds || 2700;

  const occupied = tables
    .filter((t) => t.status === "OCCUPIED")
    .map((t) => {
      const elapsed = Number(t.seated_seconds || 0);
      const estRemaining = Math.max(60, avgTurnSeconds - elapsed);
      return {
        table_code: t.table_code,
        display_name: t.display_name,
        occupant_count: t.occupant_count,
        elapsed_seconds: elapsed,
        est_remaining_seconds: estRemaining,
      };
    })
    .sort((a, b) => a.est_remaining_seconds - b.est_remaining_seconds);

  return {
    avgTurnSeconds,
    nextTable: occupied[0] || null,
    candidates: occupied.slice(0, 3),
  };
}

module.exports = {
  getAllTables,
  generateGridLayout,
  setTableState,
  acknowledgeTable,
  evaluateTimersAndAlerts,
  getNextFreePrediction,
};
