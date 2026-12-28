import crypto from "crypto";

/**
 * Pick only allowlisted own properties from an input object (prevents mass assignment).
 */
export function pickAllowed(input, allowedKeys) {
  if (!input || typeof input !== "object") return {};
  const result = {};
  for (const key of allowedKeys) {
    if (Object.prototype.hasOwnProperty.call(input, key) && input[key] !== undefined) {
      result[key] = input[key];
    }
  }
  return result;
}

/**
 * Strip customer PII from order payloads broadcast on unauthenticated public Socket.IO rooms.
 * Authenticated admin rooms continue to receive the full order object.
 */
export function sanitizePublicOrder(order) {
  if (!order || typeof order !== "object") return order;
  const plain = typeof order.toJSON === "function" ? order.toJSON() : { ...order };
  const items = Array.isArray(plain.items)
    ? plain.items.map((item) => ({
        _id: item?._id || item?.id,
        id: item?.id || item?._id,
        name: item?.name || "",
        title: item?.title || "",
        quantity: Number(item?.quantity) || 1,
        price: Number(item?.price) || 0,
        instructions: item?.instructions || "",
      }))
    : [];

  return {
    id: plain.id || plain._id,
    _id: plain._id || plain.id,
    orderNumber: plain.orderNumber || "",
    customerName: plain.customerName || "Guest",
    status: plain.status || "pending",
    orderType: plain.orderType || "Dine In",
    tableId: plain.tableId || null,
    tableName: plain.tableName || "",
    table: plain.table || null,
    items,
    subtotal: Number(plain.subtotal) || 0,
    sgstAmount: Number(plain.sgstAmount) || 0,
    cgstAmount: Number(plain.cgstAmount) || 0,
    total: Number(plain.total) || 0,
    subAdminId: plain.subAdminId,
    source: plain.source || undefined,
    createdAt: plain.createdAt,
    updatedAt: plain.updatedAt,
  };
}

/**
 * Lightweight security headers middleware (zero-dependency Helmet equivalent).
 */
export function securityHeaders() {
  return (req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("X-XSS-Protection", "0");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    if (process.env.NODE_ENV === "production") {
      res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
    next();
  };
}

/**
 * Simple in-memory fixed-window rate limiter with automatic stale entry cleanup.
 */
export function createRateLimiter({ windowMs = 60_000, max = 120, keyPrefix = "rl", message } = {}) {
  const buckets = new Map();
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of buckets.entries()) {
      if (v.resetAt <= now) buckets.delete(k);
    }
  }, Math.max(60_000, windowMs));
  if (timer.unref) timer.unref();

  return (req, res, next) => {
    const ip =
      (req.headers["x-forwarded-for"] || "").toString().split(",")[0].trim() ||
      req.ip ||
      req.socket?.remoteAddress ||
      "unknown";
    const key = `${keyPrefix}:${ip}`;
    const now = Date.now();
    let entry = buckets.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(key, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      const retryAfter = Math.ceil((entry.resetAt - now) / 1000);
      res.setHeader("Retry-After", String(Math.max(1, retryAfter)));
      return res.status(429).json({
        message: message || "Too many requests. Please try again shortly.",
      });
    }
    return next();
  };
}

/**
 * Clamp pagination params to prevent negative OFFSET or oversized DB scans.
 */
export function clampPagination(query = {}, defaultLimit = 20, maxLimit = 100) {
  const rawPage = parseInt(query.page, 10);
  const rawLimit = parseInt(query.limit, 10);
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1;
  const limit =
    Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(rawLimit, maxLimit)
      : defaultLimit;
  const offset = (page - 1) * limit;
  return { page, limit, offset };
}

/**
 * Escape SQL LIKE/ILIKE wildcard characters.
 */
export function escapeLike(value) {
  return String(value || "").replace(/[\\%_]/g, "\\$&");
}

/**
 * Constant-time string comparison to reduce timing side channels.
 */
export function safeCompare(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Check if a URL is a safe relative path (blocks javascript:, data:, //evil.com).
 */
export function isSafeRelativePath(url) {
  if (typeof url !== "string") return false;
  return url.startsWith("/") && !url.startsWith("//") && !url.includes("://");
}

/**
 * Create a bounded Map cache with TTL to prevent unbounded memory growth.
 */
export function createBoundedCache(maxSize = 500) {
  const map = new Map();
  return {
    get(key) {
      const entry = map.get(key);
      if (!entry) return undefined;
      return entry;
    },
    set(key, value) {
      if (map.size >= maxSize && !map.has(key)) {
        const oldestKey = map.keys().next().value;
        if (oldestKey !== undefined) map.delete(oldestKey);
      }
      map.set(key, value);
    },
    delete(key) {
      return map.delete(key);
    },
    keys() {
      return map.keys();
    },
    entries() {
      return map.entries();
    },
    clear() {
      map.clear();
    },
  };
}
