"use strict";

const crypto = require("crypto");
const express = require("express");
const path = require("path");
const fs = require("fs");
const { createClient } = require("@supabase/supabase-js");

const app = express();
const PORT = Number(process.env.PORT || 3000);

const SUPABASE_URL =
  process.env.SUPABASE_URL || "https://mjcxe1fqpywqtnttrsrl.supabase.co";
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
    countries: ["US", "CA", "FR", "BE", "CH", "ZA"]
  },
  standard: {
    minUsd: 5,
    maxUsd: 5,
    etaMinutes: 20,
    countries: ["RU", "CN", "BR", "JP", "SG", "QA"]
  },
  eco: {
    minUsd: 3,
    maxUsd: 4.5,
    etaMinutes: 15,
    countries: ["CD", "BJ", "CI", "CM", "NG", "IN"]
  }
};

function normalizeRefCode(raw) {
  const code = String(raw || "numbi").trim().toLowerCase().slice(0, 32);
  return /^[a-z0-9_-]+$/.test(code) ? code : null;
}

function cleanText(val, maxLen = 1000) {
  if (typeof val !== "string") return "";
  return val.trim().slice(0, maxLen);
}

app.use(
  express.json({
    limit: "256kb",
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    }
  })
);

function verifyHmacSignature(secret, rawBody, signatureHeader) {
  if (!secret) return true;
  if (!signatureHeader || !rawBody) return false;
  const cleanSig = String(signatureHeader).replace(/^sha256=/i, "").trim();
  const expectedHex = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  const a = Buffer.from(cleanSig, "hex");
  const b = Buffer.from(expectedHex, "hex");
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

// --- Santé du service ---
app.get("/health", async (_req, res) => {
  try {
    const { error } = await supabaseAdmin.from("deposits").select("id").limit(1);
    const dbOk = !error;
    return res.status(dbOk ? 200 : 503).json({
      ok: dbOk,
      db: dbOk ? "ok" : "error",
      cdf_per_usd: CDF_PER_USD,
      sms_provider_configured: Boolean(SMS_PROVIDER_BASE_URL && SMS_PROVIDER_API_KEY),
      verification_mode: "manual_or_webhook"
    });
  } catch (err) {
    return res.status(500).json({ ok: false, db: "error", message: err.message });
  }
});

// --- Parrainage (RPC atomique Supabase) ---
app.get("/api/referrals/:code", async (req, res) => {
  const code = normalizeRefCode(req.params.code);
  if (!code) {
    return res.status(400).json({ ok: false, error: "Code de parrainage invalide." });
  }

  const { data, error } = await supabaseAdmin
    .from("referrals")
    .select("ref_code, clicks_count, updated_at")
    .eq("ref_code", code)
    .maybeSingle();

  if (error) return res.status(500).json({ ok: false, error: error.message });
  return res.json({
    ok: true,
    ref_code: code,
    clicks_count: data ? Number(data.clicks_count) : 0,
    updated_at: data ? data.updated_at : null
  });
});

app.post("/api/referrals/track", async (req, res) => {
  const code = normalizeRefCode(req.body && req.body.ref_code);
  if (!code) {
    return res.status(400).json({ ok: false, error: "Code de parrainage invalide." });
  }

  const { data, error } = await supabaseAdmin.rpc("increment_referral_clicks", {
    p_code: code
  });

  if (error) return res.status(500).json({ ok: false, error: error.message });
  const row = Array.isArray(data) ? data[0] : data;
  return res.json({ ok: true, referral: row });
});

// --- Partenariats ---
app.post("/api/partnerships", async (req, res) => {
  const body = req.body || {};
  const name = cleanText(body.name, 120);
  const plan = cleanText(body.plan, 120);
  const payment_method = cleanText(body.payment_method, 40);
  const blockchain = cleanText(body.blockchain, 40) || null;
  const wallet_or_phone = cleanText(body.wallet_or_phone, 160) || null;
  const details = cleanText(body.details, 2000);

  if (!name || !plan || !payment_method || !details) {
    return res.status(400).json({ ok: false, error: "Champs obligatoires manquants." });
  }

  const { data, error } = await supabaseAdmin
    .from("partnerships")
    .insert([{ name, plan, payment_method, blockchain, wallet_or_phone, details }])
    .select()
    .single();

  if (error) return res.status(500).json({ ok: false, error: error.message });
  return res.json({ ok: true, partnership: data });
});

// --- Campagnes publicitaires ---
app.post("/api/ads/campaigns", async (req, res) => {
  const body = req.body || {};
  const brand = cleanText(body.brand, 120);
  const plan = cleanText(body.plan, 120);
  const payment_method = cleanText(body.payment_method, 40);
  const blockchain = cleanText(body.blockchain, 40) || null;
  const wallet_or_phone = cleanText(body.wallet_or_phone, 160) || null;
  const copy_text = cleanText(body.copy_text, 2000);

  if (!brand || !plan || !payment_method || !copy_text) {
    return res.status(400).json({ ok: false, error: "Champs obligatoires manquants." });
  }

  const { data, error } = await supabaseAdmin
    .from("ad_campaigns")
    .insert([{ brand, plan, payment_method, blockchain, wallet_or_phone, copy_text }])
    .select()
    .single();

  if (error) return res.status(500).json({ ok: false, error: error.message });
  return res.json({ ok: true, campaign: data });
});

// --- Ambassadeurs ---
app.post("/api/ambassadors", async (req, res) => {
  const body = req.body || {};
  const full_name = cleanText(body.full_name, 120);
  const channel = cleanText(body.channel, 160);
  const estimated_invites = Math.max(1, Math.min(1000000, Number(body.estimated_invites || 1) || 1));
  const payout_target = cleanText(body.payout_target, 160);
  const promo_plan = cleanText(body.promo_plan, 1000);

  if (!full_name || !channel || !payout_target || !promo_plan) {
    return res.status(400).json({ ok: false, error: "Champs obligatoires manquants." });
  }

  const { data, error } = await supabaseAdmin
    .from("ambassadors")
    .insert([{ full_name, channel, estimated_invites, payout_target, promo_plan }])
    .select()
    .single();

  if (error) return res.status(500).json({ ok: false, error: error.message });
  return res.json({ ok: true, ambassador: data });
});

// --- Commandes SMS ---
app.post("/api/orders/whatsapp-auto", async (req, res) => {
  const body = req.body || {};
  const tierKey = TIER_CATALOG[body.tier] ? body.tier : "eco";
  const service = cleanText(body.service || "whatsapp", 40);
  const country = cleanText(body.country, 10).toUpperCase();
  const payment_method = cleanText(body.payment_method || "usdt", 40).toLowerCase();
  const blockchain = cleanText(body.blockchain, 40) || null;
  const wallet_address = cleanText(body.wallet_address, 160) || null;
  const phone = cleanText(body.phone, 40);
  const reference = cleanText(body.reference, 120);

  if (!country || !phone || !reference) {
    return res.status(400).json({ ok: false, error: "Pays, téléphone et référence requis." });
  }

  const orderPayload = {
    tier: tierKey,
    service,
    country,
    payment_method,
    blockchain,
    wallet_address,
    phone,
    reference,
    status: "waiting_sms",
    verification_status: "pending_manual_review",
    otp_code: null
  };

  const { data, error } = await supabaseAdmin
    .from("orders")
    .insert([orderPayload])
    .select()
    .single();

  if (error) {
    return res.status(500).json({ ok: false, error: error.message });
  }
  return res.json({ ok: true, order: data });
});

app.get("/api/orders/:id/otp", async (req, res) => {
  const orderId = cleanText(req.params.id, 80);
  if (!orderId) {
    return res.status(400).json({ ok: false, error: "Identifiant de commande invalide." });
  }

  const { data, error } = await supabaseAdmin
    .from("orders")
    .select("id, status, verification_status, otp_code")
    .eq("id", orderId)
    .maybeSingle();

  if (error) {
    return res.status(500).json({ ok: false, error: error.message });
  }
  if (!data) {
    return res.status(404).json({ ok: false, error: "Commande introuvable." });
  }
  return res.json({ ok: true, order: data });
});

// --- Webhooks Mobile Money ---
app.post("/webhooks/airtel", (req, res) => {
  const sig = req.headers["x-signature"] || req.headers["x-airtel-signature"];
  if (!verifyHmacSignature(AIRTEL_WEBHOOK_SECRET, req.rawBody, sig)) {
    return res.status(401).json({ ok: false, error: "Invalid signature" });
  }
  return res.json({ ok: true });
});

app.post("/webhooks/mpesa", (req, res) => {
  const sig = req.headers["x-signature"] || req.headers["x-mpesa-signature"];
  if (!verifyHmacSignature(MPESA_WEBHOOK_SECRET, req.rawBody, sig)) {
    return res.status(401).json({ ok: false, error: "Invalid signature" });
  }
  return res.json({ ok: true });
});

// --- Fichiers statiques ---
const publicDir = path.join(__dirname, "public");
if (fs.existsSync(publicDir)) {
  app.use(express.static(publicDir));
}
app.use(express.static(__dirname));

app.get("*", (_req, res) => {
  const publicIndex = path.join(publicDir, "index.html");
  const rootIndex = path.join(__dirname, "index.html");
  if (fs.existsSync(publicIndex)) return res.sendFile(publicIndex);
  if (fs.existsSync(rootIndex)) return res.sendFile(rootIndex);
  return res.status(404).send("index.html introuvable");
});

app.listen(PORT, () => {
  console.log(`SMS Direct serveur démarré sur le port ${PORT}`);
});
