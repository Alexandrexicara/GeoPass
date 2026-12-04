require("dotenv").config();

const express = require("express");
const cors = require("cors");
const { Pool } = require("pg");
const { evaluateLocationEvent } = require("./authorization");

const app = express();
const port = Number(process.env.PORT || 3000);

app.use(cors({ origin: process.env.CORS_ORIGIN || true }));
app.use(express.json({ limit: "32kb" }));

const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_URL.includes("localhost")
        ? false
        : { rejectUnauthorized: false }
    })
  : null;

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "geopass-api", databaseConfigured: Boolean(pool) });
});

app.post("/api/v1/location-events", async (req, res) => {
  if (!pool) {
    return res.status(503).json({
      status: "UNAVAILABLE",
      message: "Banco de dados não configurado."
    });
  }

  const { deviceId, stationId, latitude, longitude, accuracyMeters, source } = req.body || {};

  if (
    !deviceId ||
    !stationId ||
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    latitude < -90 || latitude > 90 ||
    longitude < -180 || longitude > 180
  ) {
    return res.status(400).json({ error: "Dados de localização inválidos." });
  }

  try {
    const deviceResult = await pool.query(
      "SELECT id, user_id, active FROM devices WHERE id = $1",
      [deviceId]
    );

    if (!deviceResult.rowCount || !deviceResult.rows[0].active) {
      return res.status(404).json({ status: "RED", reason: "DEVICE_NOT_REGISTERED" });
    }

    const stationResult = await pool.query(
      "SELECT id, name, latitude, longitude, radius_meters, active FROM stations WHERE id = $1",
      [stationId]
    );

    if (!stationResult.rowCount || !stationResult.rows[0].active) {
      return res.status(404).json({ status: "RED", reason: "STATION_NOT_FOUND" });
    }

    const walletResult = await pool.query(
      "SELECT balance_cents FROM wallets WHERE user_id = $1",
      [deviceResult.rows[0].user_id]
    );

    const wallet = walletResult.rows[0];
    const station = stationResult.rows[0];
    const decision = evaluateLocationEvent({
      latitude,
      longitude,
      accuracyMeters,
      source,
      station,
      balanceCents: wallet ? Number(wallet.balance_cents) : 0
    });

    await pool.query(
      `INSERT INTO authorization_events
       (device_id, station_id, source, latitude, longitude, accuracy_meters, decision, reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        deviceId,
        stationId,
        source || "gps",
        latitude,
        longitude,
        Number.isFinite(accuracyMeters) ? accuracyMeters : null,
        decision.status,
        decision.reason
      ]
    );

    return res.json({
      stationId,
      stationName: station.name,
      status: decision.status,
      reason: decision.reason,
      balanceCents: wallet ? Number(wallet.balance_cents) : 0,
      distanceMeters: decision.distanceMeters,
      authorizationScope: "ALL_ENTRY_GATES_IN_STATION",
      fareDebit: "NOT_PERFORMED"
    });
  } catch (error) {
    console.error("[GeoPass] location event failed:", error);
    return res.status(500).json({ error: "Falha ao processar localização." });
  }
});

app.listen(port, () => {
  console.log(`GeoPass API listening on port ${port}`);
});
