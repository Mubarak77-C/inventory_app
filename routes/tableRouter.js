const express = require("express");
const router = express.Router();
const { requireRole } = require("../middleware/authMiddleware");
const tableController = require("../controllers/tableController");

const floorAccess = requireRole("admin", "manager", "staff");

router.get("/tableReservation", floorAccess, tableController.showTableReservation);
router.post("/tableReservation/layout", floorAccess, tableController.createGridLayout);
router.post("/tableReservation/:id/simulate", floorAccess, tableController.simulateTableState);
router.post("/tableReservation/:id/acknowledge", floorAccess, tableController.acknowledgeTableAction);
router.post("/api/cv/table-telemetry", tableController.ingestCvTelemetry);

module.exports = router;
