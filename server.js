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

// ===== MODULE TRADUCTION VIDÉO (À PLACER AVANT app.get("*", ...)) =====
const multer = require("multer");
const os = require("os");

const videoUploadDir = path.join(os.tmpdir(), "sms-direct-videos");
fs.mkdirSync(videoUploadDir, { recursive: true });

const uploadVideo = multer({
  dest: videoUploadDir,
  limits: { fileSize: 1024 * 1024 * 1024 * 3 } // jusqu'à 3 Go pour vidéos longues
});

const videoJobs = new Map();

async function verifyVideoOrderPayment(orderId, quote) {
  if (quote.isFree) return { paid: true, reason: "free_preview" };
  if (!orderId || typeof orderId !== "string") {
    return { paid: false, reason: "missing_order_id" };
  }

  // Si Supabase est configuré, vérifie une commande payée couvrant le devis
  if (typeof supabase !== "undefined" && supabase) {
    const { data, error } = await supabase
      .from("orders")
      .select("id, status, amount_usd")
      .eq("id", orderId.trim())
      .maybeSingle();

    if (error || !data) {
      return { paid: false, reason: "order_not_found" };
    }
    const isPaidStatus = ["paid", "completed", "confirmed"].includes(
      String(data.status || "").toLowerCase()
    );
    const coversAmount =
      data.amount_usd === undefined ||
      data.amount_usd === null ||
      Number(data.amount_usd) >= quote.priceUsd;

    return { paid: isPaidStatus && coversAmount, reason: isPaidStatus ? "ok" : "unpaid" };
  }

  return { paid: false, reason: "supabase_unavailable" };
}

app.post("/api/translate-video", uploadVideo.single("video"), async (req, res) => {
  const uploadedPath = req.file ? req.file.path : null;

  try {
    if (!uploadedPath) {
      return res.status(400).json({ error: "Aucun fichier vidéo reçu." });
    }

    const quotaMod = await import("./services/videoQuota.js");
    const pricingMod = await import("./services/videoPricing.js");
    const translatorMod = await import("./services/videoTranslator.js");

    const duration = await quotaMod.getVideoDuration(uploadedPath);
    const quote = pricingMod.calculateVideoQuote(duration);
    const orderId = (req.body && req.body.orderId) ? String(req.body.orderId).trim() : "";

    const payment = await verifyVideoOrderPayment(orderId, quote);
    if (!payment.paid) {
      await quotaMod.safeRemoveFile(uploadedPath);
      return res.status(402).json({
        error: `Les ${quotaMod.FREE_PREVIEW_SECONDS} premières secondes sont gratuites. Tarif pour cette vidéo : ${quote.priceUsd} $ (${quote.priceCdf} CDF).`,
        quote,
        paymentUrl: "#paiement"
      });
    }

    const jobId = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString("hex");
    const workDir = path.join(videoUploadDir, `job_${jobId}`);
    fs.mkdirSync(workDir, { recursive: true });

    const sourceLang = (req.body && req.body.sourceLang) || "auto";
    const targetLang = (req.body && req.body.targetLang) || "fr";
    const outputMode = (req.body && req.body.outputMode) || "srt";

    videoJobs.set(jobId, {
      jobId,
      status: "queued",
      progress: 0,
      quote,
      orderId: orderId || null,
      createdAt: Date.now()
    });

    // Traitement asynchrone pour éviter les timeouts sur les vidéos de 2h+
    setImmediate(async () => {
      try {
        videoJobs.set(jobId, { ...videoJobs.get(jobId), status: "processing", progress: 5 });

        const processSource = quote.isFree
          ? await quotaMod.extractFreePreviewAudio(
              uploadedPath,
              path.join(workDir, "preview.mp3"),
              quotaMod.FREE_PREVIEW_SECONDS
            )
          : uploadedPath;

        const chunks = await translatorMod.splitMediaIntoChunks(processSource, workDir, 600);
        const result = await translatorMod.translateMediaChunks({
          chunks,
          sourceLang,
          targetLang,
          outputMode,
          onProgress: async (percent) => {
            const current = videoJobs.get(jobId);
            if (current) {
              videoJobs.set(jobId, { ...current, progress: percent });
            }
          }
        });

        const ext = result.format === "vtt" ? "vtt" : "srt";
        const outputFile = path.join(workDir, `translation.${ext}`);
        fs.writeFileSync(outputFile, result.content, "utf8");

        videoJobs.set(jobId, {
          ...videoJobs.get(jobId),
          status: "completed",
          progress: 100,
          format: result.format,
          outputFile,
          downloadUrl: `/api/translate-video/${encodeURIComponent(jobId)}/download`,
          srt: result.srt
        });
      } catch (err) {
        videoJobs.set(jobId, {
          ...videoJobs.get(jobId),
          status: "failed",
          error: err.message || "Erreur de traduction vidéo."
        });
      } finally {
        await quotaMod.safeRemoveFile(uploadedPath);
      }
    });

    return res.status(202).json({
      jobId,
      status: "queued",
      quote
    });
  } catch (err) {
    if (uploadedPath) {
      try { fs.unlinkSync(uploadedPath); } catch (_) {}
    }
    return res.status(500).json({ error: err.message || "Erreur serveur." });
  }
});

app.get("/api/translate-video/:jobId", (req, res) => {
  const job = videoJobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ error: "Job introuvable." });
  }
  const { outputFile, ...safeJob } = job;
  return res.json(safeJob);
});

app.get("/api/translate-video/:jobId/download", (req, res) => {
  const job = videoJobs.get(req.params.jobId);
  if (!job || job.status !== "completed" || !job.outputFile || !fs.existsSync(job.outputFile)) {
    return res.status(404).json({ error: "Fichier traduit indisponible." });
  }
  const filename = path.basename(job.outputFile);
  return res.download(job.outputFile, filename);
});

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
