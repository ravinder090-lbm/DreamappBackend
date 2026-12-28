import jwt from "jsonwebtoken";
import { SubAdmin } from "../models/SubAdmin.js";
import { DeliveryAgent } from "../models/DeliveryAgent.js";

const statusCache = new Map();
const STATUS_CACHE_TTL_MS = 60 * 1000; // 1 min cache to keep checks fast while revoking deactivated users promptly

const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [k, v] of statusCache.entries()) {
    if (v.expiresAt <= now) statusCache.delete(k);
  }
}, 2 * 60 * 1000);
if (cleanupTimer.unref) cleanupTimer.unref();

export function invalidateAuthStatusCache(id, role = null) {
  if (!id) return;
  const idStr = String(id);
  if (role) {
    statusCache.delete(`${role}:${idStr}`);
  } else {
    statusCache.delete(`subadmin:${idStr}`);
    statusCache.delete(`delivery_agent:${idStr}`);
    statusCache.delete(idStr);
  }
}

async function isAccountActive(payload) {
  if (!payload || !payload.id) return false;
  if (payload.role !== "subadmin" && payload.role !== "delivery_agent") return true;

  const cacheKey = `${payload.role}:${payload.id}`;
  const cached = statusCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.active;
  }

  let active = true;
  try {
    if (payload.role === "subadmin") {
      const subAdmin = await SubAdmin.findByPk(payload.id, { attributes: ["id", "status"] });
      active = Boolean(subAdmin && subAdmin.status === "active");
    } else if (payload.role === "delivery_agent") {
      const agent = await DeliveryAgent.findByPk(payload.id, { attributes: ["id"] });
      active = Boolean(agent);
    }
  } catch (_) {
    // Fail open only on transient DB hiccup so valid live traffic isn't dropped
    return true;
  }

  statusCache.set(cacheKey, { active, expiresAt: Date.now() + STATUS_CACHE_TTL_MS });
  return active;
}

export function requireAuth(allowedRoles = []) {
  return async (req, res, next) => {
    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;

    if (!token) {
      return res.status(401).json({ message: "Authentication required" });
    }

    try {
      const payload = jwt.verify(token, process.env.JWT_SECRET);

      if (allowedRoles.length > 0 && !allowedRoles.includes(payload.role)) {
        return res.status(403).json({ message: "You do not have access to this panel" });
      }

      const active = await isAccountActive(payload);
      if (!active) {
        return res.status(403).json({ message: "Account is inactive or no longer exists" });
      }

      req.user = payload;
      return next();
    } catch (error) {
      return res.status(401).json({ message: "Invalid or expired token" });
    }
  };
}
