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

app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);

function verifyHmacSignature(secret, rawBody, signatureHeader) {
  if (!secret) return true;
  if (!signatureHeader || !rawBody) return false;

  const cleanSig = String(signatureHeader).replace(/^sha256=/i, "").trim();
  const expectedHex = crypto
    .createHmac("sha256", secret)
    .update(rawBody)
    .digest("hex");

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
      sms_provider_configured: Boolean(SMS_PROVIDER_BASE_URL && SMS_PROVIDER_API_KEY),
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      db: "error",
      message: err.message,
    });
  }
});

async function handlePaymentWebhook(provider, req, res) {
  const secret = provider === "airtel" ? AIRTEL_WEBHOOK_SECRET : MPESA_WEBHOOK_SECRET;
  const sig = req.header("x-signature") || req.header("x-webhook-signature") || "";

  if (!verifyHmacSignature(secret, req.rawBody, sig)) {
    return res.status(401).json({ ok: false, error: "Signature webhook invalide." });
  }

  const body = req.body || {};
  const reference = String(body.reference || body.tx_ref || body.id || "").trim();
  const amountUsd = Number(body.amount_usd ?? body.usd ?? 0);
  const status = String(body.status || "approved").toLowerCase();

  if (!reference) {
    return res.status(400).json({ ok: false, error: "Référence manquante." });
  }

  const { error } = await supabaseAdmin.from("deposits").upsert(
    {
      reference,
      provider,
      amount_usd: amountUsd > 0 ? amountUsd : 3,
      status,
    },
    { onConflict: "reference" }
  );

  if (error) {
    return res.status(500).json({ ok: false, error: error.message });
  }

  return res.status(200).json({ ok: true, reference, provider, status });
}

app.post("/api/webhooks/airtel", (req, res) => handlePaymentWebhook("airtel", req, res));
app.post("/api/webhooks/mpesa", (req, res) => handlePaymentWebhook("mpesa", req, res));

async function requestSmsProviderNumber({ service, country }) {
  if (!SMS_PROVIDER_BASE_URL || !SMS_PROVIDER_API_KEY) {
    return {
      phone: null,
      provider_order_id: null,
      status: "pending_provider_config",
    };
  }

  const url = `${SMS_PROVIDER_BASE_URL}/orders?service=${encodeURIComponent(
    service
  )}&country=${encodeURIComponent(country)}`;

  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SMS_PROVIDER_API_KEY}`,
      "Content-Type": "application/json",
    },
  });

  if (!response.ok) {
    throw new Error(`Fournisseur SMS HTTP ${response.status}`);
  }

  const data = await response.json();
  return {
    phone: data.phone || data.number || null,
    provider_order_id: data.id || data.order_id || null,
    status: data.otp_code ? "completed" : "waiting_sms",
  };
}

app.post("/api/orders/whatsapp-auto", async (req, res) => {
  try {
    const body = req.body || {};
    const tierKey = String(body.tier || "eco").toLowerCase();
    const tier = TIER_CATALOG[tierKey] || TIER_CATALOG.eco;
    const service = String(body.service || "whatsapp").toLowerCase();
    const country = String(body.country || "CD").trim().toUpperCase();
    const phone = String(body.phone || "").trim();
    const reference = String(body.reference || "").trim();

    if (!reference) {
      return res.status(400).json({ ok: false, error: "Référence de dépôt requise." });
    }

    const { data: deposit, error: depErr } = await supabaseAdmin
      .from("deposits")
      .select("*")
      .eq("reference", reference)
      .maybeSingle();

    if (depErr || !deposit || deposit.status !== "approved") {
      return res.status(402).json({
        ok: false,
        error: "Dépôt introuvable ou non approuvé.",
      });
    }

    if (deposit.consumed) {
      return res.status(409).json({
        ok: false,
        error: "Cette référence de dépôt a déjà été consommée.",
      });
    }

    const depositUsd = Number(deposit.amount_usd || 0);
    if (depositUsd < tier.minUsd) {
      return res.status(402).json({
        ok: false,
        error: `Montant insuffisant (${depositUsd} $ < ${tier.minUsd} $ pour le palier ${tierKey}).`,
      });
    }

    const { data: consumedDeposit, error: consumeErr } = await supabaseAdmin
      .from("deposits")
      .update({ consumed: true })
      .eq("reference", reference)
      .eq("consumed", false)
      .select()
      .maybeSingle();

    if (consumeErr || !consumedDeposit) {
      return res.status(409).json({
        ok: false,
        error: "Conflit lors de la consommation du dépôt.",
      });
    }

    let providerInfo = {
      phone: null,
      provider_order_id: null,
      status: "waiting_sms",
    };

    try {
      providerInfo = await requestSmsProviderNumber({ service, country });
    } catch (providerErr) {
      console.warn("Erreur fournisseur SMS :", providerErr.message);
      providerInfo.status = "provider_error";
    }

    const { data: order, error: orderErr } = await supabaseAdmin
      .from("orders")
      .insert({
        tier: tierKey,
        service,
        country,
        phone: providerInfo.phone || phone || null,
        deposit_reference: reference,
        estimated_eta_minutes: tier.etaMinutes,
        provider_order_id: providerInfo.provider_order_id,
        status: providerInfo.status,
      })
      .select()
      .single();

    if (orderErr) {
      return res.status(500).json({ ok: false, error: orderErr.message });
    }

    return res.status(201).json({ ok: true, order });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/orders/:id/otp", async (req, res) => {
  try {
    const orderId = String(req.params.id || "").trim();
    if (!orderId) {
      return res.status(400).json({ ok: false, error: "ID commande manquant." });
    }

    const { data: order, error } = await supabaseAdmin
      .from("orders")
      .select("*")
      .eq("id", orderId)
      .maybeSingle();

    if (error || !order) {
      return res.status(404).json({ ok: false, error: "Commande introuvable." });
    }

    if (
      !order.otp_code &&
      order.provider_order_id &&
      SMS_PROVIDER_BASE_URL &&
      SMS_PROVIDER_API_KEY
    ) {
      try {
        const otpUrl = `${SMS_PROVIDER_BASE_URL}/orders/${encodeURIComponent(
          order.provider_order_id
        )}`;
        const resp = await fetch(otpUrl, {
          headers: { Authorization: `Bearer ${SMS_PROVIDER_API_KEY}` },
        });
        if (resp.ok) {
          const remote = await resp.json();
          const otpCode = remote.otp_code || remote.code || null;
          if (otpCode) {
            const { data: updated } = await supabaseAdmin
              .from("orders")
              .update({ otp_code: String(otpCode), status: "completed" })
              .eq("id", order.id)
              .select()
              .single();
            if (updated) {
              return res.status(200).json({ ok: true, order: updated });
            }
          }
        }
      } catch (_err) {}
    }

    return res.status(200).json({ ok: true, order });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.use(express.static(__dirname));
app.use(express.static(path.join(__dirname, "public")));

app.get("/", (_req, res) => {
  const candidates = [
    path.join(__dirname, "index.html"),
    path.join(__dirname, "public", "index.html"),
  ];
  const found = candidates.find((p) => fs.existsSync(p));
  if (found) {
    return res.sendFile(found);
  }
  return res.status(404).json({
    ok: false,
    error: "index.html introuvable",
    dirname: __dirname,
  });
});

app.listen(PORT, () => {
  console.log(`SMS-Direct RDC démarré sur le port ${PORT}`);
});
