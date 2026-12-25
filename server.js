 verifyVideoOrderPayment(orderId, quote) {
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
