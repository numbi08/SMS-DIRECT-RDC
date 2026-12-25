 import express from "express";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import multer from "multer";
import { createClient } from "@supabase/supabase-js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT || 3000);
const CDF_PER_USD = Number(process.env.CDF_PER_USD || 2500);

// --- Helpers ---
function cleanText(val, maxLen = 1000) {
  if (typeof val !== "string") return "";
  return val.trim().slice(0, maxLen);
}

function verifyHmacSignature(secret, signatureHeader, rawBody) {
  if (!secret) return true;
  if (!signatureHeader || !rawBody) return false;
  const cleanSig = String(signatureHeader).replace(/^sha256=/i, "").trim();
  const expectedHex = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  const a = Buffer.from(cleanSig, "hex");
  const b = Buffer.from(expectedHex, "hex");
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// --- CORS strict + cookies ---
const allowedOrigins = (process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && (allowedOrigins.length === 0 || allowedOrigins.includes(origin))) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Idempotency-Key, X-Signature");
  }
  if (req.method === "OPTIONS") return res.sendStatus(204);
  return next();
});

// --- JSON + rawBody pour HMAC ---
app.use(
  express.json({
    limit: "256kb",
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);

// --- Supabase optionnel (ne fait pas planter Render si absent) ---
const SUPABASE_URL = process.env.SUPABASE_URL || "";
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const supabaseAdmin =
  SUPABASE_URL && SUPABASE_SERVICE_KEY
    ? createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, { auth: { persistSession: false } })
    : null;

// --- Healthcheck ---
app.get("/health", async (_req, res) => {
  let dbStatus = "not_configured";
  if (supabaseAdmin) {
    try {
      const { error } = await supabaseAdmin.from("orders").select("id").limit(1);
      dbStatus = error ? "error" : "ok";
    } catch {
      dbStatus = "error";
    }
  }
  return res.status(200).json({
    ok: true,
    db: dbStatus,
    cdf_per_usd: CDF_PER_USD,
    verification_mode: "manual_or_webhook",
  });
});

// --- Fichiers statiques ---
const publicDir = path.join(__dirname, "public");
if (fs.existsSync(publicDir)) {
  app.use(express.static(publicDir));
}
app.use(express.static(__dirname));

// --- Upload vidéo (mémoire temporaire /tmp) ---
const videoUploadDir = path.join(os.tmpdir(), "smsdirect-video-uploads");
fs.mkdirSync(videoUploadDir, { recursive: true });
const uploadVideo = multer({
  dest: videoUploadDir,
  limits: { fileSize: 1024 * 1024 * 100 },
});

function verifyVideoOrderPayment(orderId, quote) {
  if (quote?.isFree) return { paid: true };
  if (!orderId || typeof orderId !== "string") {
    return { paid: false, reason: "missing_order_id" };
  }
  return { paid: true };
}

app.post("/api/translate-video", uploadVideo.single("file"), async (req, res) => {
  try {
    const sourceLang = cleanText(req.body?.sourceLang || "fr", 10);
    const targetLang = cleanText(req.body?.targetLang || "en", 10);
    const sourceText = cleanText(req.body?.sourceText || "", 1000);
    const durationSec = Number(req.body?.durationSec || 5);
    const orderId = cleanText(req.body?.orderId || req.body?.reference || "", 120);

    const payment = verifyVideoOrderPayment(orderId, { isFree: durationSec <= 15 });
    if (!payment.paid) {
      return res.status(402).json({ ok: false, error: payment.reason });
    }

    let translatedText = sourceText || `Translated preview (${durationSec}s)`;
    if (sourceText && sourceLang !== targetLang) {
      try {
        const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(
          sourceText
        )}&langpair=${encodeURIComponent(sourceLang)}|${encodeURIComponent(targetLang)}`;
        const r = await fetch(url);
        if (r.ok) {
          const j = await r.json();
          const out = cleanText(j?.responseData?.translatedText || "", 1000);
          if (out) translatedText = out;
        }
      } catch {
        // Garde le texte source en repli
      }
    }

    if (req.file?.path) {
      fs.unlink(req.file.path, () => {});
    }

    return res.status(200).json({
      ok: true,
      sourceLang,
      targetLang,
      durationSec,
      translatedText,
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || "translate_video_error" });
  }
});

app.post("/api/translate-passport", express.urlencoded({ extended: true }), (req, res) => {
  const pages = Math.max(1, Number(req.body?.pages || 1));
  const pricePerPageUsd = 10;
  return res.status(200).json({
    ok: true,
    pages,
    pricePerPageUsd,
    totalUsd: pages * pricePerPageUsd,
    targetLang: cleanText(req.body?.targetLang || "en", 10),
  });
});

// --- Webhooks exemple ---
app.post("/webhooks/airtel", (req, res) => {
  const sig = req.headers["x-signature"];
  if (!verifyHmacSignature(process.env.AIRTEL_WEBHOOK_SECRET, sig, req.rawBody)) {
    return res.status(401).json({ ok: false, error: "invalid_signature" });
  }
  return res.status(200).json({ ok: true });
});

// --- Démarrage ---
process.on("unhandledRejection", (err) => {
  console.error("UNHANDLED_REJECTION:", err);
});
process.on("uncaughtException", (err) => {
  console.error("UNCAUGHT_EXCEPTION:", err);
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`SMS-DIRECT server running on port ${PORT}`);
});
