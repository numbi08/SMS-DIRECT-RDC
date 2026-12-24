import express from "express";
import { requireAdmin } from "../middleware/requireAdmin.js";

const router = express.Router();

router.post("/payments/:orderId/verify", requireAdmin, async (req, res) => {
  const { orderId } = req.params;
  const idempotencyKey = req.get("Idempotency-Key");

  if (!idempotencyKey || idempotencyKey.trim().length < 8) {
    return res.status(400).json({ error: "En-tête Idempotency-Key requis." });
  }

  const db = req.app.locals.db;
  if (!db) {
    return res.status(500).json({ error: "Base de données non initialisée." });
  }

  const { reference, amount, currency = "USD", notes = "" } = req.body ?? {};
  const client = await db.connect();

  try {
    await client.query("BEGIN");

    const existingEvent = await client.query(
      `SELECT id, order_id, status, payload
       FROM payment_events
       WHERE idempotency_key = $1`,
      [idempotencyKey.trim()]
    );

    if (existingEvent.rowCount > 0) {
      await client.query("COMMIT");
      const ev = existingEvent.rows[0];
      return res.status(200).json({
        ok: true,
        idempotent_replay: true,
        order_id: ev.order_id,
        status: ev.status,
        event_id: ev.id,
      });
    }

    const orderRes = await client.query(
      `SELECT id, status
       FROM orders
       WHERE id = $1
       FOR UPDATE`,
      [orderId]
    );

    if (orderRes.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Commande introuvable." });
    }

    const eventRes = await client.query(
      `INSERT INTO payment_events (order_id, idempotency_key, status, payload)
       VALUES ($1, $2, 'verified', $3::jsonb)
       RETURNING id, status`,
      [
        orderId,
        idempotencyKey.trim(),
        JSON.stringify({ reference, amount, currency, notes }),
      ]
    );

    await client.query(
      `UPDATE orders
       SET status = 'paid', updated_at = NOW()
       WHERE id = $1`,
      [orderId]
    );

    await client.query(
      `INSERT INTO admin_audit_logs (admin_id, action, target_type, target_id, metadata)
       VALUES ($1, 'verify_payment', 'order', $2, $3::jsonb)`,
      [
        req.admin?.id || "admin-main",
        orderId,
        JSON.stringify({
          idempotency_key: idempotencyKey.trim(),
          event_id: eventRes.rows[0].id,
          reference,
          amount,
          currency,
        }),
      ]
    );

    await client.query("COMMIT");

    return res.status(200).json({
      ok: true,
      idempotent_replay: false,
      order_id: orderId,
      status: "paid",
      event_id: eventRes.rows[0].id,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    if (err?.code === "23505") {
      return res.status(409).json({ error: "Conflit d'idempotence détecté." });
    }
    console.error("verifyPayment error:", err);
    return res.status(500).json({ error: "Erreur lors de la validation du paiement." });
  } finally {
    client.release();
  }
});

export default router;
