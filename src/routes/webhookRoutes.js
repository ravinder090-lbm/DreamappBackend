import crypto from "crypto";
import express from "express";

const router = express.Router();

// GET request to verify the webhook (Meta WhatsApp API requirement)
router.get("/", (req, res) => {
  const verifyToken = process.env.WEBHOOK_VERIFY_TOKEN;
  if (!verifyToken) {
    return res.status(503).send("Webhook verify token not configured");
  }

  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode && token) {
    const tokenBuf = Buffer.from(String(token), "utf8");
    const expectedBuf = Buffer.from(String(verifyToken), "utf8");
    const matches =
      tokenBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(tokenBuf, expectedBuf);

    if (mode === "subscribe" && matches) {
      return res.status(200).send(String(challenge || ""));
    }
    return res.sendStatus(403);
  }

  return res.sendStatus(400);
});

// Verify Meta X-Hub-Signature-256 when WHATSAPP_APP_SECRET is configured
function verifySignature(req) {
  const appSecret = process.env.WHATSAPP_APP_SECRET;
  if (!appSecret) {
    return process.env.NODE_ENV !== "production";
  }
  const sigHeader = req.headers["x-hub-signature-256"];
  if (!sigHeader || typeof sigHeader !== "string" || !req.rawBody) {
    return false;
  }
  const expected =
    "sha256=" +
    crypto.createHmac("sha256", appSecret).update(req.rawBody).digest("hex");
  const sigBuf = Buffer.from(sigHeader, "utf8");
  const expBuf = Buffer.from(expected, "utf8");
  return sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf);
}

// POST request to receive incoming messages and status updates
router.post("/", (req, res) => {
  if (!verifySignature(req)) {
    return res.sendStatus(401);
  }

  const body = req.body;
  if (!body || !body.object) {
    return res.sendStatus(404);
  }

  const entryValue = body.entry?.[0]?.changes?.[0]?.value;
  const message = entryValue?.messages?.[0];
  const statusObj = entryValue?.statuses?.[0];

  if (message) {
    const phoneNumberId = entryValue?.metadata?.phone_number_id || "";
    const from = message.from || "";
    const msgBody = message.text?.body || `[${message.type || "non-text"}]`;
    console.log(`Webhook message from ${from} to ${phoneNumberId}: ${msgBody}`);
  } else if (statusObj) {
    console.log(`Webhook status for ${statusObj.recipient_id}: ${statusObj.status}`);
  }

  return res.status(200).send("EVENT_RECEIVED");
});

export default router;
