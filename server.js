"use strict";

const crypto = require("crypto");
const express = require("express");
const path = require("path");
const fs = require("fs");
const { createClient } = require("@supabase/supabase-js");

const app = express();
const PORT = Number(process.env.PORT || 3000);

const SUPABASE_URL =
  process.env.SUPABASE_URL || "https://mjcxelfqpywqtnttrsrl.supabase.co";
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.warn("Attention : SUPABASE_URL ou SUPABASE_SERVICE_ROLE_KEY est manquante.");
}

const supabaseAdmin = createClient(
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY || "missing-service-role-key",
  { auth: { persistSession: false, autoRefreshToken: false } }
);

const AIRTEL_WEBHOOK_SECRET = process.env.AIRTEL_WEBHOOK_SECRET || "";
const MPESA_WEBHOOK_SECRET = process.env.MPESA_WEBHOOK_SECRET || "";
const CDF_PER_USD = Number(process.env.CDF_PER_USD || 2500);
const SMS_PROVIDER_BASE_URL = (process.env.SMS_PROVIDER_BASE_URL || "").replace(/\/+$/, "");
const SMS_PROVIDER_API_KEY = process.env.SMS_PROVIDER_API_KEY || "";

const TIER_CATALOG = {
  prioritaire: {
    minUsd: 10,
    maxUsd: 12,
    etaMinutes: 20,
    countries: ["US", "CA", "FR", "BE", "CH", "ZA"],
  },
  standard: {
    minUsd: 5,
    maxUsd: 5,
    etaMinutes: 20,
    countries: ["RU", "CN", "BR", "JP", "SG", "QA"],
  },
  eco: {
    minUsd: 3,
    maxUsd: 4.5,
    etaMinutes: 20,
    countries: ["CD", "BJ", "CI", "CM", "NG", "IN"],
  },
};

function resolveTier(tierInput) {
  const key = String(tierInput || "eco").toLowerCase().trim();
  return TIER_CATALOG[key] ? { tier: key, ...TIER_CATALOG[key] } : null;
}

app.use(
  express.json({
    limit: "1mb",
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization,x-signature,x-webhook-signature,x-hub-signature-256");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

function timingSafeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const cleanA = a.replace(/^sha256=/i, "").trim().toLowerCase();
  const cleanB = b.replace(/^sha256=/i, "").trim().toLowerCase();
  if (cleanA.length !== cleanB.length || cleanA.length === 0) return false;
  return crypto.timingSafeEqual(Buffer.from(cleanA, "utf8"), Buffer.from(cleanB, "utf8"));
}

function verifyHmacSignature(rawBodyBuf, signatureHeader, secret) {
  if (!secret || !signatureHeader || !rawBodyBuf) return false;
  const expected = crypto.createHmac("sha256", secret).update(rawBodyBuf).digest("hex");
  return timingSafeEqualHex(signatureHeader, expected);
}

function toUsdAmount({ amount_usd, amount_cdf }) {
  if (typeof amount_usd === "number" && Number.isFinite(amount_usd) && amount_usd > 0) {
    return Number(amount_usd.toFixed(6));
  }
  if (typeof amount_cdf === "number" && Number.isFinite(amount_cdf) && amount_cdf > 0) {
    return Number((amount_cdf / CDF_PER_USD).toFixed(6));
  }
  return null;
}

app.get("/health", async (_req, res) => {
  try {
    const { error } = await supabaseAdmin.from("wallets").select("id").limit(1);
    if (error) {
      return res.status(503).json({ ok: false, service: "sms-direct-rdc", db: "error", message: error.message });
    }
    return res.status(200).json({
      ok: true,
      service: "sms-direct-rdc",
      db: "ok",
      cdf_per_usd: CDF_PER_USD,
      sms_provider_configured: Boolean(SMS_PROVIDER_BASE_URL && SMS_PROVIDER_API_KEY),
      tiers: TIER_CATALOG,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    return res.status(503).json({ ok: false, error: err.message });
  }
});

async function handleMobileMoneyWebhook(provider, secret, req, res) {
  const sig =
    req.header("x-signature") ||
    req.header("x-webhook-signature") ||
    req.header("x-hub-signature-256") ||
    "";

  if (!verifyHmacSignature(req.rawBody, sig, secret)) {
    return res.status(401).json({ ok: false, error: "Invalid webhook signature" });
  }

  const payload = req.body || {};
  const reference = String(payload.reference || payload.tx_ref || payload.transaction_id || "").trim();
  const userId = String(payload.user_id || payload.account_ref || "").trim();
  const status = String(payload.status || "SUCCESS").toUpperCase();
  const amountUsd = toUsdAmount({
    amount_usd: Number(payload.amount_usd),
    amount_cdf: Number(payload.amount_cdf || payload.amount),
  });

  if (!reference || !amountUsd) {
    return res.status(400).json({ ok: false, error: "Missing reference or valid amount" });
  }

  const eventId = String(payload.event_id || `${provider}:${reference}`);
  const { error: eventErr } = await supabaseAdmin.from("webhook_events").insert({
    event_id: eventId,
    provider,
    reference,
    payload,
  });

  if (eventErr && eventErr.code === "23505") {
    return res.status(200).json({ ok: true, duplicate: true, reference });
  }
  if (eventErr) {
    return res.status(500).json({ ok: false, error: "Webhook log failed", detail: eventErr.message });
  }

  if (!["SUCCESS", "COMPLETED", "PAID", "APPROVED"].includes(status)) {
    return res.status(200).json({ ok: true, ignored_status: status, reference });
  }

  const { data: existingDeposit } = await supabaseAdmin
    .from("deposits")
    .select("id, status")
    .eq("reference", reference)
    .maybeSingle();

  if (!existingDeposit) {
    const { error: depErr } = await supabaseAdmin.from("deposits").insert({
      reference,
      provider,
      user_id: userId || null,
      amount_usd: amountUsd,
      status: "approved",
      consumed: false,
    });
    if (depErr) {
      return res.status(500).json({ ok: false, error: "Deposit insert failed", detail: depErr.message });
    }
  } else if (existingDeposit.status !== "approved") {
    await supabaseAdmin.from("deposits").update({ status: "approved" }).eq("id", existingDeposit.id);
  }

  return res.status(200).json({ ok: true, provider, reference, amount_usd: amountUsd });
}

app.post("/api/webhooks/airtel", (req, res) =>
  handleMobileMoneyWebhook("airtel", AIRTEL_WEBHOOK_SECRET, req, res)
);

app.post("/api/webhooks/mpesa", (req, res) =>
  handleMobileMoneyWebhook("mpesa", MPESA_WEBHOOK_SECRET, req, res)
);

app.post("/api/orders/whatsapp-auto", async (req, res) => {
  const { reference, phone, country, service, user_id, tier } = req.body || {};
  const ref = String(reference || "").trim();
  const cleanPhone = String(phone || "").trim();
  const cleanCountry = String(country || "CD").trim().toUpperCase();
  const cleanService = String(service || "whatsapp").trim().toLowerCase();

  if (!ref || !cleanPhone) {
    return res.status(400).json({ ok: false, error: "reference and phone are required" });
  }

  const tierConfig = resolveTier(tier);
  if (!tierConfig) {
    return res.status(400).json({ ok: false, error: "Invalid tier (prioritaire|standard|eco)" });
  }

  const { data: deposit, error: depErr } = await supabaseAdmin
    .from("deposits")
    .select("id, status, consumed, amount_usd")
    .eq("reference", ref)
    .maybeSingle();

  if (depErr) {
    return res.status(500).json({ ok: false, error: depErr.message });
  }

  if (!deposit || deposit.status !== "approved" || deposit.consumed) {
    return res.status(402).json({
      ok: false,
      error: "Payment required: no valid unconsumed approved deposit for this reference",
    });
  }

  const paidUsd = Number(deposit.amount_usd || 0);
  if (paidUsd < tierConfig.minUsd) {
    return res.status(402).json({
      ok: false,
      error: `Insufficient deposit for ${tierConfig.tier}: minimum ${tierConfig.minUsd} USD required`,
      paid_usd: paidUsd,
      required_min_usd: tierConfig.minUsd,
    });
  }

  const { data: claimed, error: claimErr } = await supabaseAdmin
    .from("deposits")
    .update({ consumed: true })
    .eq("id", deposit.id)
    .eq("consumed", false)
    .select("id")
    .maybeSingle();

  if (claimErr || !claimed) {
    return res.status(409).json({ ok: false, error: "Deposit already consumed" });
  }

  let providerOrderId = null;
  let assignedPhone = cleanPhone;
  let orderStatus = "paid_pending_dispatch";

  if (SMS_PROVIDER_BASE_URL && SMS_PROVIDER_API_KEY) {
    try {
      const resp = await fetch(`${SMS_PROVIDER_BASE_URL}/orders`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${SMS_PROVIDER_API_KEY}`,
        },
        body: JSON.stringify({
          country: cleanCountry,
          service: cleanService,
          tier: tierConfig.tier,
          max_price_usd: tierConfig.maxUsd,
        }),
      });

      if (!resp.ok) {
        await supabaseAdmin.from("deposits").update({ consumed: false }).eq("id", deposit.id);
        return res.status(502).json({ ok: false, error: "SMS provider rejected order" });
      }

      const providerData = await resp.json().catch(() => ({}));
      providerOrderId = providerData.id || providerData.order_id || null;
      assignedPhone = providerData.phone || providerData.number || cleanPhone;
      orderStatus = providerOrderId ? "waiting_sms" : "paid_pending_dispatch";
    } catch (err) {
      await supabaseAdmin.from("deposits").update({ consumed: false }).eq("id", deposit.id);
      return res.status(502).json({ ok: false, error: "SMS provider unreachable", detail: err.message });
    }
  }

  const { data: order, error: orderErr } = await supabaseAdmin
    .from("orders")
    .insert({
      reference: ref,
      user_id: user_id || null,
      phone: assignedPhone,
      country: cleanCountry,
      service: cleanService,
      tier: tierConfig.tier,
      estimated_eta_minutes: tierConfig.etaMinutes,
      amount_usd: deposit.amount_usd,
      provider_order_id: providerOrderId,
      status: orderStatus,
    })
    .select("*")
    .single();

  if (orderErr) {
    return res.status(500).json({ ok: false, error: orderErr.message });
  }

  return res.status(201).json({
    ok: true,
    tier: tierConfig.tier,
    eta_minutes: tierConfig.etaMinutes,
    order,
  });
});

app.get("/api/orders/:id/otp", async (req, res) => {
  const orderId = req.params.id;
  const { data: order, error } = await supabaseAdmin
    .from("orders")
    .select("id, status, phone, provider_order_id, otp_code, estimated_eta_minutes")
    .eq("id", orderId)
    .maybeSingle();

  if (error || !order) {
    return res.status(404).json({ ok: false, error: "Order not found" });
  }

  if (!order.otp_code && order.provider_order_id && SMS_PROVIDER_BASE_URL && SMS_PROVIDER_API_KEY) {
    try {
      const r = await fetch(`${SMS_PROVIDER_BASE_URL}/orders/${order.provider_order_id}`, {
        headers: { Authorization: `Bearer ${SMS_PROVIDER_API_KEY}` },
      });
      if (r.ok) {
        const info = await r.json().catch(() => ({}));
        const code = info.otp_code || info.code || info.sms_code || null;
        if (code) {
          await supabaseAdmin
            .from("orders")
            .update({ otp_code: String(code), status: "completed" })
            .eq("id", order.id);
          order.otp_code = String(code);
          order.status = "completed";
        }
      }
    } catch (_) {}
  }

  return res.status(200).json({ ok: true, order });
});

const indexPath = path.join(__dirname, "index.html");
if (fs.existsSync(indexPath)) {
  app.get("/", (_req, res) => res.sendFile(indexPath));
}

app.listen(PORT, () => {
  console.log(`SMS-DIRECT-RDC backend listening on port ${PORT}`);
});
