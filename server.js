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

app.use(
  express.json({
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

app.get("/health", async (_req, res) => {
  try {
    const { error } = await supabaseAdmin.from("deposits").select("id").limit(1);
    return res.status(200).json({
      ok: !error,
      db: error ? "error" : "ok",
      cdf_per_usd: CDF_PER_USD,
      sms_provider_configured: Boolean(SMS_PROVIDER_BASE_URL && SMS_PROVIDER_API_KEY)
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      db: "error",
      message: err.message
    });
  }
});

// --- Parrainage (Supabase) ---
app.get("/api/referrals/:code", async (req, res) => {
  const code = String(req.params.code || "numbi").trim().toLowerCase();
  const { data, error } = await supabaseAdmin
    .from("referrals")
    .select("ref_code, clicks_count")
    .eq("ref_code", code)
    .maybeSingle();

  if (error) return res.status(500).json({ ok: false, error: error.message });
  return res.json({ ok: true, ref_code: code, clicks_count: data ? data.clicks_count : 0 });
});

app.post("/api/referrals/track", async (req, res) => {
  const code = String((req.body && req.body.ref_code) || "numbi").trim().toLowerCase();
  const { data: existing, error: readErr } = await supabaseAdmin
    .from("referrals")
    .select("ref_code, clicks_count")
    .eq("ref_code", code)
    .maybeSingle();

  if (readErr) return res.status(500).json({ ok: false, error: readErr.message });

  const nextCount = (existing ? Number(existing.clicks_count) : 0) + 1;
  const { data, error } = await supabaseAdmin
    .from("referrals")
    .upsert({ ref_code: code, clicks_count: nextCount, updated_at: new Date().toISOString() })
    .select()
    .single();

  if (error) return res.status(500).json({ ok: false, error: error.message });
  return res.json({ ok: true, referral: data });
});

// --- Partenariats (Supabase) ---
app.post("/api/partnerships", async (req, res) => {
  const { name, plan, payment_method, blockchain, wallet_or_phone, details } = req.body || {};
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

// --- Campagnes publicitaires (Supabase) ---
app.post("/api/ads/campaigns", async (req, res) => {
  const { brand, plan, payment_method, blockchain, wallet_or_phone, copy_text } = req.body || {};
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

// --- Ambassadeurs (Supabase) ---
app.post("/api/ambassadors", async (req, res) => {
  const { full_name, channel, estimated_invites, payout_target, promo_plan } = req.body || {};
  if (!full_name || !channel || !payout_target || !promo_plan) {
    return res.status(400).json({ ok: false, error: "Champs obligatoires manquants." });
  }
  const { data, error } = await supabaseAdmin
    .from("ambassadors")
    .insert([{
      full_name,
      channel,
      estimated_invites: Number(estimated_invites || 1),
      payout_target,
      promo_plan
    }])
    .select()
    .single();

  if (error) return res.status(500).json({ ok: false, error: error.message });
  return res.json({ ok: true, ambassador: data });
});

// --- Commandes SMS ---
app.post("/api/orders/whatsapp-auto", async (req, res) => {
  const { tier, service, country, payment_method, blockchain, wallet_address, phone, reference } = req.body || {};
  const tierKey = TIER_CATALOG[tier] ? tier : "eco";
  if (!country || !phone || !reference) {
    return res.status(400).json({ ok: false, error: "Pays, téléphone et référence requis." });
  }

  const orderPayload = {
    tier: tierKey,
    service: service || "whatsapp",
    country,
    payment_method: payment_method || "usdt",
    blockchain: blockchain || null,
    wallet_address: wallet_address || null,
    phone,
    reference,
    status: "waiting_sms",
    otp_code: null
  };

  const { data, error } = await supabaseAdmin
    .from("orders")
    .insert([orderPayload])
    .select()
    .single();

  if (error) {
    return res.status(200).json({
      ok: true,
      order: { id: "ORD-" + Date.now(), ...orderPayload }
    });
  }
  return res.json({ ok: true, order: data });
});

app.get("/api/orders/:id/otp", async (req, res) => {
  const { data, error } = await supabaseAdmin
    .from("orders")
    .select("id, status, otp_code")
    .eq("id", req.params.id)
    .maybeSingle();

  if (error || !data) {
    return res.json({ ok: true, order: { id: req.params.id, status: "waiting_sms", otp_code: null } });
  }
  return res.json({ ok: true, order: data });
});

// --- Webhooks Mobile Money (optionnel) ---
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
