require("dotenv").config();

const express = require("express");
const cors = require("cors");
const { Pool } = require("pg");
const { evaluateLocationEvent } = require("./authorization");

const app = express();
const port = Number(process.env.PORT || 3000);

app.use(cors({ origin: process.env.CORS_ORIGIN ? process.env.CORS_ORIGIN.split(",").map(value => value.trim()) : true, credentials: true }));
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
const { registerAdminAuth, requireAdmin, requireCentral } = require("./admin-auth");
app.locals.geopassPool = pool;
registerAdminAuth(app, pool, bcrypt);

app.post("/api/v1/register", async (req, res) => {
  if (!pool) return res.status(503).json({ error: "Banco de dados não configurado." });

  const {
    fullName, cpf, email, phone, password, deviceId, deviceLabel,
    manufacturer, model, platform, osVersion, latitude, longitude,
    accuracyMeters, locationTimestamp
  } = req.body || {};

  const digitsCpf = String(cpf || "").replace(/\D/g, "");
  const normalizedEmail = String(email || "").trim().toLowerCase();

  if (!fullName || digitsCpf.length !== 11 || !normalizedEmail ||
      !/^\S+@\S+\.\S+$/.test(normalizedEmail) ||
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

const { registerCustomerPaymentRoutes } = require("./customer-payments");
registerCustomerPaymentRoutes(app, pool, bcrypt);

const { registerFareRoutes } = require("./fare-routes");
registerFareRoutes(app, pool, evaluateLocationEvent);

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
    let decision = evaluateLocationEvent({
      latitude,
      longitude,
      accuracyMeters,
      source,
      station,
      balanceCents: wallet ? Number(wallet.balance_cents) : 0
    });
    // An override may resolve only an insufficient-balance false negative.
    // It must never bypass the station geofence or location-quality checks.
    if (decision.reason === "INSUFFICIENT_BALANCE") {
      const releaseResult = await pool.query(
        `UPDATE geopass_manual_releases
         SET status = 'USED', used_at = NOW()
         WHERE id = (
           SELECT id FROM geopass_manual_releases
           WHERE device_id = $1 AND station_id = $2 AND status = 'ACTIVE'
             AND expires_at > NOW()
           ORDER BY created_at DESC
           LIMIT 1
           FOR UPDATE SKIP LOCKED
         )
         RETURNING id`,
        [deviceId, stationId]
      );
      if (releaseResult.rowCount) {
        decision = { status: "GREEN", reason: "MANUAL_ADMIN_RELEASE", distanceMeters: decision.distanceMeters };
      }
    }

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



app.get("/api/v1/admin/config", requireAdmin, requireCentral, async (_req, res) => {
  if (!pool) return res.status(503).json({ error: "Banco de dados não configurado." });
  try {
    const result = await pool.query("SELECT config_key, config_value FROM geopass_admin_config WHERE organization_id=$1", [req.admin.organizationId]);
    const config = Object.fromEntries(result.rows.map(row => [row.config_key, row.config_value]));
    const count = await pool.query("SELECT COUNT(*)::int AS count FROM stations WHERE organization_id=$1", [req.admin.organizationId]);
    return res.json({ config, stationCount: count.rows[0].count });
  } catch (error) {
    console.error("[GeoPass admin] config read:", error);
    return res.status(500).json({ error: "Não foi possível carregar as configurações. Verifique se a migration 003 foi executada." });
  }
});

app.put("/api/v1/admin/config", requireAdmin, requireCentral, async (req, res) => {
  if (!pool) return res.status(503).json({ error: "Banco de dados não configurado." });
  const allowed = ["hardware", "recognition"];
  const entries = Object.entries(req.body || {}).filter(([key, value]) =>
    allowed.includes(key) && value && typeof value === "object" && !Array.isArray(value)
  );
  if (!entries.length) return res.status(400).json({ error: "Nenhuma configuração válida enviada." });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const [key, value] of entries) {
      await client.query(
        `INSERT INTO geopass_admin_config (config_key, config_value, updated_at)
         VALUES ($1, $2::jsonb, NOW())
         ON CONFLICT (config_key) DO UPDATE SET config_value = EXCLUDED.config_value, updated_at = NOW()`,
        [key, JSON.stringify(value)]
      );
    }
    await client.query("COMMIT");
    return res.json({ ok: true, message: "Configuração administrativa salva no banco de dados." });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("[GeoPass admin] config write:", error);
    return res.status(500).json({ error: "Falha ao salvar configuração administrativa." });
  } finally { client.release(); }
});

app.get("/api/v1/admin/stations", requireAdmin, async (req, res) => {
  if (!pool) return res.status(503).json({ error: "Banco de dados não configurado." });
  try {
    const result = req.admin.role === "central" ? await pool.query("SELECT id, name, latitude, longitude, radius_meters, active, fare_cents, currency_code FROM stations WHERE organization_id=$1 ORDER BY name", [req.admin.organizationId]) : await pool.query("SELECT id, name, latitude, longitude, radius_meters, active, fare_cents, currency_code FROM stations WHERE organization_id=$1 AND id=ANY($2::text[]) ORDER BY name", [req.admin.organizationId, req.admin.stationIds]);
    return res.json({ stations: result.rows });
  } catch (error) {
    console.error("[GeoPass admin] stations read:", error);
    return res.status(500).json({ error: "Não foi possível listar estações." });
  }
});

app.put("/api/v1/admin/stations/:stationId/tariff", requireAdmin, async (req, res) => {
  if (!pool) return res.status(503).json({ error: "Banco de dados não configurado." });
  const fareCents = Number(req.body?.fareCents);
  const currencyCode = String(req.body?.currencyCode || "BRL").toUpperCase();
  if (!Number.isSafeInteger(fareCents) || fareCents < 1 || !/^[A-Z]{3}$/.test(currencyCode)) {
    return res.status(400).json({ error: "Informe uma tarifa positiva em centavos e uma moeda ISO de 3 letras." });
  }
  if (req.admin.role === "station_admin" && !req.admin.stationIds.includes(String(req.params.stationId))) {
    return res.status(403).json({ error: "Você não tem acesso a esta estação." });
  }
  try {
    const result = await pool.query(
      "UPDATE stations SET fare_cents=$1, currency_code=$2 WHERE id=$3 AND organization_id=$4 RETURNING id,name,fare_cents,currency_code",
      [fareCents, currencyCode, req.params.stationId, req.admin.organizationId]
    );
    if (!result.rowCount) return res.status(404).json({ error: "Estação não encontrada nesta organização." });
    return res.json({ ok: true, station: result.rows[0], message: "Tarifa atualizada. O novo valor será aplicado às próximas passagens." });
  } catch (error) {
    console.error("[GeoPass admin] tariff update:", error);
    return res.status(500).json({ error: "Falha ao atualizar tarifa." });
  }
});

app.post("/api/v1/admin/stations", requireAdmin, requireCentral, async (req, res) => {
  if (!pool) return res.status(503).json({ error: "Banco de dados não configurado." });
  const { id, name, latitude, longitude, radiusMeters, fareCents = 0, currencyCode = "BRL", active = true } = req.body || {};
  if (!id || !name || !Number.isFinite(latitude) || !Number.isFinite(longitude) ||
      latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180 ||
      !Number.isInteger(radiusMeters) || radiusMeters < 1 || !Number.isSafeInteger(fareCents) || fareCents < 0 || !/^[A-Z]{3}$/.test(String(currencyCode).toUpperCase())) {
    return res.status(400).json({ error: "Informe código, nome, coordenadas, raio, tarifa em centavos e moeda válida." });
  }
  try {
    await pool.query(
      `INSERT INTO stations (id, name, latitude, longitude, radius_meters, active, fare_cents, currency_code)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, latitude=EXCLUDED.latitude,
       longitude=EXCLUDED.longitude, radius_meters=EXCLUDED.radius_meters, active=EXCLUDED.active,
       fare_cents=EXCLUDED.fare_cents, currency_code=EXCLUDED.currency_code`,
      [String(id).trim(), String(name).trim(), latitude, longitude, radiusMeters, Boolean(active), fareCents, String(currencyCode).toUpperCase()]
    );
    return res.status(201).json({ ok: true, message: "Estação salva com sucesso." });
  } catch (error) {
    console.error("[GeoPass admin] station write:", error);
    return res.status(500).json({ error: "Falha ao salvar estação." });
  }
});


app.get("/api/v1/admin/users/search", requireAdmin, async (req, res) => {
  if (!pool) return res.status(503).json({ error: "Banco de dados não configurado." });
  const term = String(req.query.q || "").trim();
  if (term.length < 3) return res.status(400).json({ error: "Informe CPF, e-mail, telefone ou ID do aparelho (mínimo 3 caracteres)." });
  const digits = term.replace(/\\D/g, "");
  try {
    const result = await pool.query(
      `SELECT u.id AS user_id, u.full_name, u.cpf, u.email, u.phone,
              COALESCE(w.balance_cents, 0)::bigint AS balance_cents,
              d.id AS device_id, d.device_label, d.manufacturer, d.model, d.platform, d.active AS device_active
       FROM users u
       LEFT JOIN wallets w ON w.user_id = u.id
       LEFT JOIN devices d ON d.user_id = u.id
       WHERE (u.cpf = $1 OR LOWER(u.email) = LOWER($2)
          OR regexp_replace(COALESCE(u.phone,''), '[^0-9]', '', 'g') = $3
          OR d.id = $4)
         AND ($5::boolean OR EXISTS (SELECT 1 FROM authorization_events ae WHERE ae.device_id=d.id AND ae.station_id=ANY($6::text[])))
       ORDER BY u.created_at DESC LIMIT 20`,
      [digits, term, digits, term, req.admin.role === "central", req.admin.stationIds]
    );
    return res.json({ users: result.rows });
  } catch (error) {
    console.error("[GeoPass admin] user search:", error);
    return res.status(500).json({ error: "Falha ao consultar cadastro e carteira." });
  }
});

app.post("/api/v1/admin/manual-releases", requireAdmin, async (req, res) => {
  if (!pool) return res.status(503).json({ error: "Banco de dados não configurado." });
  const { userId, deviceId, stationId, reason } = req.body || {};
  const explanation = String(reason || "").trim();
  if (req.admin.role === "station_admin" && !req.admin.stationIds.includes(String(stationId))) return res.status(403).json({ error: "Você não tem acesso a esta estação." });
  if (!userId || !deviceId || !stationId || explanation.length < 8) {
    return res.status(400).json({ error: "Selecione usuário, aparelho e estação e informe o motivo da liberação (mínimo 8 caracteres)." });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const check = await client.query(
      `SELECT u.id, d.id AS device_id, w.balance_cents
       FROM users u JOIN devices d ON d.user_id=u.id
       JOIN wallets w ON w.user_id=u.id
       JOIN stations s ON s.id=$3 AND s.active=TRUE
       WHERE u.id=$1 AND d.id=$2 AND d.active=TRUE
       FOR UPDATE OF w`,
      [userId, deviceId, stationId]
    );
    if (!check.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Usuário, aparelho ou estação ativa não encontrados." });
    }
    const verifiedBalance = Number(check.rows[0].balance_cents);
    if (verifiedBalance <= 0) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "A carteira consultada no servidor está sem saldo. A liberação manual não foi criada." });
    }
    const release = await client.query(
      `INSERT INTO geopass_manual_releases
       (user_id, device_id, station_id, reason, balance_verified_cents, expires_at, created_by)
       VALUES ($1,$2,$3,$4,$5,NOW() + INTERVAL '5 minutes',$6)
       RETURNING id, expires_at`,
      [userId, deviceId, stationId, explanation, verifiedBalance, req.admin.email]
    );
    await client.query("COMMIT");
    return res.status(201).json({
      ok: true,
      releaseId: release.rows[0].id,
      balanceVerifiedCents: verifiedBalance,
      expiresAt: release.rows[0].expires_at,
      message: "Liberação excepcional criada. É válida por 5 minutos e para uma única passagem/localização do aparelho nesta estação."
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("[GeoPass admin] manual release:", error);
    return res.status(500).json({ error: "Não foi possível criar a liberação excepcional." });
  } finally { client.release(); }
});

app.get("/api/v1/admin/events", requireAdmin, async (req, res) => {
  if (!pool) return res.status(503).json({ error: "Banco de dados não configurado." });
  try {
    const result = await pool.query(
      `SELECT e.id, e.created_at, s.name AS station_name, e.decision, e.reason,
              u.full_name, u.cpf, u.phone, d.id AS device_id,
              COALESCE(w.balance_cents, 0)::bigint AS balance_cents
       FROM authorization_events e
       JOIN stations s ON s.id=e.station_id
       JOIN devices d ON d.id=e.device_id
       JOIN users u ON u.id=d.user_id
       LEFT JOIN wallets w ON w.user_id=u.id
       WHERE ($1::boolean OR e.station_id=ANY($2::text[]))
       ORDER BY e.created_at DESC LIMIT 100`, [req.admin.role === "central", req.admin.stationIds]
    );
    return res.json({ events: result.rows });
  } catch (error) {
    console.error("[GeoPass admin] events read:", error);
    return res.status(500).json({ error: "Falha ao carregar eventos." });
  }
});

app.listen(port, () => {
  console.log(`GeoPass API listening on port ${port}`);
});
