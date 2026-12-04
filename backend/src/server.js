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

const bcrypt = require("bcryptjs");

app.post("/api/v1/register", async (req, res) => {
  if (!pool) return res.status(503).json({ error: "Banco de dados não configurado." });

  const {
    fullName, cpf, email, phone, password, deviceId, deviceLabel,
    manufacturer, model, platform, osVersion, latitude, longitude,
    accuracyMeters, locationTimestamp
  } = req.body || {};

  const digitsCpf = String(cpf || "").replace(/\\D/g, "");
  const normalizedEmail = String(email || "").trim().toLowerCase();

  if (!fullName || digitsCpf.length !== 11 || !normalizedEmail ||
      !/^\\S+@\\S+\\.\\S+$/.test(normalizedEmail) ||
      !phone || String(password || "").length < 8 || !deviceId ||
      !manufacturer || !model || !platform || !osVersion) {
    return res.status(400).json({
      error: "Preencha nome, CPF, e-mail, telefone, senha (mínimo 8 caracteres) e dados do aparelho."
    });
  }

  const hasLocation = Number.isFinite(latitude) && Number.isFinite(longitude);
  if ((latitude !== undefined || longitude !== undefined) && !hasLocation) {
    return res.status(400).json({ error: "Coordenadas de localização inválidas." });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const passwordHash = await bcrypt.hash(password, 12);
    const userResult = await client.query(
      `INSERT INTO users (full_name, cpf, email, phone, password_hash)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, full_name, email`,
      [String(fullName).trim(), digitsCpf, normalizedEmail, String(phone).trim(), passwordHash]
    );
    const user = userResult.rows[0];

    await client.query(
      `INSERT INTO devices
       (id, user_id, device_label, manufacturer, model, platform, os_version, last_ip)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [String(deviceId), user.id, deviceLabel || model, manufacturer, model, platform, osVersion, req.ip]
    );

    await client.query(
      "INSERT INTO wallets (user_id, balance_cents) VALUES ($1, 0)",
      [user.id]
    );

    if (hasLocation) {
      await client.query(
        `INSERT INTO device_location_samples
         (device_id, latitude, longitude, accuracy_meters, source, captured_at)
         VALUES ($1, $2, $3, $4, 'gps', COALESCE($5::timestamptz, NOW()))`,
        [String(deviceId), latitude, longitude,
         Number.isFinite(accuracyMeters) ? accuracyMeters : null,
         locationTimestamp || null]
      );
    }

    await client.query("COMMIT");
    return res.status(201).json({
      ok: true,
      user: { id: user.id, fullName: user.full_name, email: user.email },
      device: { id: String(deviceId), linked: true },
      locationRegistered: hasLocation,
      message: "Cadastro criado. A carteira começa sem créditos."
    });
  } catch (error) {
    await client.query("ROLLBACK");
    if (error.code === "23505") {
      return res.status(409).json({ error: "CPF, e-mail ou aparelho já cadastrado." });
    }
    console.error("[GeoPass] registration failed:", error);
    return res.status(500).json({ error: "Não foi possível concluir o cadastro." });
  } finally {
    client.release();
  }
});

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
