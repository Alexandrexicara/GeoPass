const { randomUUID } = require("crypto");

function registerFareRoutes(app, pool, evaluateLocationEvent) {
  app.post("/api/v1/location-events", async (req, res) => {
    if (!pool) return res.status(503).json({ status: "UNAVAILABLE", message: "Banco de dados não configurado." });
    const { eventId, deviceId, stationId, latitude, longitude, accuracyMeters, source } = req.body || {};
    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if (!eventId || !uuidPattern.test(String(eventId)) || !deviceId || !stationId ||
        !Number.isFinite(latitude) || !Number.isFinite(longitude) ||
        latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
      return res.status(400).json({ error: "Informe eventId único (UUID), aparelho, estação e coordenadas válidas." });
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const previous = await client.query(
        "SELECT decision, reason, fare_cents, balance_after_cents FROM authorization_events WHERE event_id=$1",
        [eventId]
      );
      if (previous.rowCount) {
        await client.query("COMMIT");
        const p = previous.rows[0];
        return res.json({
          eventId, stationId, status: p.decision, reason: p.reason,
          fareCents: Number(p.fare_cents),
          balanceCents: p.balance_after_cents === null ? null : Number(p.balance_after_cents),
          duplicate: true, fareDebit: p.decision === "GREEN" ? "ALREADY_PROCESSED" : "NOT_CHARGED",
          authorizationScope: "ALL_ENTRY_GATES_IN_STATION"
        });
      }

      const deviceResult = await client.query(
        "SELECT id, user_id, active FROM devices WHERE id=$1 FOR UPDATE", [deviceId]
      );
      if (!deviceResult.rowCount || !deviceResult.rows[0].active) {
        await client.query("ROLLBACK");
        return res.status(404).json({ status: "RED", reason: "DEVICE_NOT_REGISTERED" });
      }
      const stationResult = await client.query(
        "SELECT id,name,latitude,longitude,radius_meters,active,fare_cents,currency_code FROM stations WHERE id=$1 FOR SHARE",
        [stationId]
      );
      if (!stationResult.rowCount || !stationResult.rows[0].active) {
        await client.query("ROLLBACK");
        return res.status(404).json({ status: "RED", reason: "STATION_NOT_FOUND" });
      }
      const station = stationResult.rows[0];
      const walletResult = await client.query(
        "SELECT balance_cents FROM wallets WHERE user_id=$1 FOR UPDATE", [deviceResult.rows[0].user_id]
      );
      const balance = walletResult.rowCount ? Number(walletResult.rows[0].balance_cents) : 0;
      const fare = Number(station.fare_cents || 0);
      let decision = evaluateLocationEvent({
        latitude, longitude, accuracyMeters, source, station, balanceCents: balance
      });
      if (decision.status === "GREEN" && fare <= 0) {
        decision = { ...decision, status: "RED", reason: "TARIFF_NOT_CONFIGURED" };
      } else if (decision.status === "GREEN" && balance < fare) {
        decision = { ...decision, status: "RED", reason: "INSUFFICIENT_BALANCE" };
      }

      let balanceAfter = balance;
      if (decision.status === "GREEN") {
        const debit = await client.query(
          "UPDATE wallets SET balance_cents=balance_cents-$1,updated_at=NOW() WHERE user_id=$2 AND balance_cents >= $1 RETURNING balance_cents",
          [fare, deviceResult.rows[0].user_id]
        );
        if (!debit.rowCount) {
          decision = { ...decision, status: "RED", reason: "INSUFFICIENT_BALANCE" };
        } else {
          balanceAfter = Number(debit.rows[0].balance_cents);
          await client.query(
            "INSERT INTO wallet_transactions(user_id,station_id,event_id,transaction_type,amount_cents,balance_after_cents,description) VALUES($1,$2,$3,'PASSAGE_DEBIT',$4,$5,$6)",
            [deviceResult.rows[0].user_id, stationId, eventId, -fare, balanceAfter, "Tarifa de passagem - " + station.name]
          );
        }
      }
      await client.query(
        "INSERT INTO authorization_events(event_id,device_id,station_id,source,latitude,longitude,accuracy_meters,decision,reason,fare_cents,balance_after_cents) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
        [eventId, deviceId, stationId, source || "gps", latitude, longitude,
          Number.isFinite(accuracyMeters) ? accuracyMeters : null, decision.status, decision.reason,
          decision.status === "GREEN" ? fare : 0, balanceAfter]
      );
      await client.query("COMMIT");
      return res.json({
        eventId, stationId, stationName: station.name, status: decision.status, reason: decision.reason,
        fareCents: decision.status === "GREEN" ? fare : 0,
        currencyCode: String(station.currency_code || "BRL").trim(),
        balanceCents: balanceAfter, distanceMeters: decision.distanceMeters,
        authorizationScope: "ALL_ENTRY_GATES_IN_STATION",
        fareDebit: decision.status === "GREEN" ? "DEBITED" : "NOT_CHARGED", duplicate: false
      });
    } catch (error) {
      await client.query("ROLLBACK");
      if (error.code === "23505") {
        const duplicate = await pool.query(
          "SELECT decision,reason,fare_cents,balance_after_cents FROM authorization_events WHERE event_id=$1",
          [eventId]
        ).catch(() => ({ rows: [] }));
        if (duplicate.rows.length) {
          const p = duplicate.rows[0];
          return res.json({
            eventId, status: p.decision, reason: p.reason, fareCents: Number(p.fare_cents),
            balanceCents: p.balance_after_cents === null ? null : Number(p.balance_after_cents),
            duplicate: true, fareDebit: p.decision === "GREEN" ? "ALREADY_PROCESSED" : "NOT_CHARGED"
          });
        }
      }
      console.error("[GeoPass] passage authorization failed:", error);
      return res.status(500).json({ error: "Falha ao processar autorização e débito da passagem." });
    } finally {
      client.release();
    }
  });
}

module.exports = { registerFareRoutes };
