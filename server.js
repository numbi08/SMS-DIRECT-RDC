
return /^[a-z0-9_-]+$/.test(code) ? code : null;
}

function cleanText(val, maxLen = 1000) {
  if (typeof val !== "string") return "";
  return val.trim().slice(0, maxLen);
}

// --- CORS strict avec support cookies HttpOnly ---
const allowedOrigins = (process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && allowedOrigins.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type,Idempotency-Key");
  }
  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }
  return next();
});

// --- JSON + rawBody pour vérification HMAC ---
app.use(
  express.json({
    limit: "256kb",
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);

function verifyHmacSignature(secret, signatureHeader, rawBody) {
  if (!secret) return true;
  if (!signatureHeader || !rawBody) return false;
  const cleanSig = String(signatureHeader).replace(/^sha256=/i, "").trim();
  const expectedHex = crypto
    .createHmac("sha256", secret)
    .update(rawBody)
    .digest("hex");
  const a = Buffer.from(cleanSig, "hex");
  const b = Buffer.from(expectedHex, "hex");
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// --- Routes Admin (ESM) ---
app.use("/api/admin", adminAuthRouter);
app.use("/api/admin", adminPaymentsRouter);

// --- Santé du service ---
app.get("/health", async (_req, res) => {
  try {
    const { error } = await supabaseAdmin.from("orders").select("id").limit(1);
    const dbOk = !error;
    return res.status(dbOk ? 200 : 500).json({
      ok: dbOk,
      db: dbOk ? "ok" : "error",
      pg_pool_configured: Boolean(pool),
      cdf_per_usd: CDF_PER_USD,
      sms_provider_configured: Boolean(SMS_PROVIDER_BASE_URL && SMS_PROVIDER_API_KEY),
      verification_mode: "manual_or_webhook",
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || "health_error" });
  }
});

// [COLLER ICI] Tes routes existantes (lignes 100-286) :
// - GET /api/referrals/:code
// - POST /api/referrals/track
// - POST /api/partnerships
// - POST /api/ads/campaigns
// - POST /api/ambassadors
// - POST /api/orders/whatsapp-auto
// - GET /api/orders/:id/otp
// - POST /webhooks/airtel
// - POST /webhooks/mpesa

// --- Fichiers statiques ---
const publicDir = path.join(__dirname, "public");
if (fs.existsSync(publicDir)) {
  app.use(express.static(publicDir));
}
app.use(express.static(__dirname));

// --- Module traduction vidéo ---
const videoUploadDir = path.join(os.tmpdir(), "smsdirect-video-uploads");
fs.mkdirSync(videoUploadDir, { recursive: true });

const uploadVideo = multer({
  dest: videoUploadDir,
  limits: { fileSize: 1024 * 1024 * 100 },
});

const videoJobs = new Map();

async function verifyVideoOrderPayment(orderId, quote) {
  if (quote?.isFree) return { paid: true };
  if (!orderId || typeof orderId !== "string") {
    return { paid: false, reason: "missing_order_id" };
  }
  const { data, error } = await supabaseAdmin
    .from("orders")
    .select("id, status, amount_usd")
    .eq("id", orderId.trim())
    .maybeSingle();

  if (error || !data) {
    return { paid: false, reason: "order_not_found" };
  }
  const isPaidStatus = ["paid", "completed", "verified"].includes(
    String(data.status || "").toLowerCase()
  );
  const coversAmount =
    data.amount_usd === undefined ||
    data.amount_usd === null ||
    Number(data.amount_usd) >= Number(quote?.amountUsd || 0);

  return { paid: isPaidStatus && coversAmount, reason: "status_or_amount" };
}

// [COLLER ICI] Tes routes vidéo (lignes 340-463) :
// - POST /api/translate-video
// - GET /api/translate-video/:jobId
// - GET /api/translate-video/:jobId/download

// --- Fallback SPA / 404 ---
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
