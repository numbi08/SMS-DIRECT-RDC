import crypto from "node:crypto";
import express from "express";

const router = express.Router();

const ADMIN_PASSWORD_HASH = process.env.ADMIN_PASSWORD_HASH || "";
const ADMIN_SESSION_SECRET = process.env.ADMIN_SESSION_SECRET || "";

function signSession(payload) {
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", ADMIN_SESSION_SECRET)
    .update(payloadB64)
    .digest("base64url");
  return `${payloadB64}.${sig}`;
}

function verifyPasswordScrypt(password, stored) {
  const [salt, expectedHex] = stored.split(":");
  if (!salt || !expectedHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, "hex");
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

router.post("/login", (req, res) => {
  const { password } = req.body ?? {};
  if (!ADMIN_PASSWORD_HASH || !ADMIN_SESSION_SECRET) {
    return res.status(500).json({ error: "Configuration admin incomplète." });
  }
  if (typeof password !== "string" || !verifyPasswordScrypt(password, ADMIN_PASSWORD_HASH)) {
    return res.status(401).json({ error: "Identifiants invalides." });
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const token = signSession({
    sub: "admin-main",
    role: "admin",
    iat: nowSec,
    exp: nowSec + 60 * 60 * 12,
  });

  res.cookie("admin_session", token, {
    httpOnly: true,
    secure: true,
    sameSite: "strict",
    path: "/api/admin",
    maxAge: 12 * 60 * 60 * 1000,
  });

  return res.json({ ok: true, role: "admin" });
});

router.post("/logout", (_req, res) => {
  res.clearCookie("admin_session", {
    httpOnly: true,
    secure: true,
    sameSite: "strict",
    path: "/api/admin",
  });
  return res.json({ ok: true });
});

export default router;
