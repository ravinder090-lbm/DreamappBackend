import { Router } from "express";
import { Op } from "sequelize";
import bcrypt from "bcrypt";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { MenuItem } from "../models/MenuItem.js";
import { Table } from "../models/Table.js";
import { User } from "../models/User.js";
import { Order } from "../models/Order.js";
import { Banner } from "../models/Banner.js";
import { SubAdmin } from "../models/SubAdmin.js";
import { Category } from "../models/Category.js";
import { Booking } from "../models/Booking.js";
import { DeliveryAgent } from "../models/DeliveryAgent.js";
import { whatsappManager } from "../lib/whatsappManager.js";
import { notifyOrderReady } from "../lib/orderNotifications.js";
import { geocodeAddress, getHaversineDistance } from "../lib/googleMaps.js";
import { invalidateOrdersCache, releaseTableIfIdle, sanitizeOrderItems } from "./orderRoutes.js";
import { sanitizePublicOrder, escapeLike, safeCompare, createRateLimiter } from "../lib/security.js";
import { SHORT_CODE_REGEX } from "../lib/shortCode.js";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isValidRestaurantRef(value) {
  const s = String(value || "").trim();
  return UUID_REGEX.test(s) || SHORT_CODE_REGEX.test(s);
}

async function resolveSubAdminByIdOrCode(ref, attributes) {
  const clean = String(ref || "").trim();
  if (UUID_REGEX.test(clean)) {
    return SubAdmin.findOne({ where: { id: clean }, attributes });
  }
  if (SHORT_CODE_REGEX.test(clean)) {
    return SubAdmin.findOne({ where: { shortCode: clean }, attributes });
  }
  return null;
}
const pinRateLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 15, keyPrefix: "pin", message: "Too many PIN attempts. Please try again later." });

function createWaiterToken(subAdminId, waiterName = "") {
  return jwt.sign(
    { role: "waiter", subAdminId: String(subAdminId), waiterName },
    process.env.JWT_SECRET,
    { expiresIn: "24h" }
  );
}

function createKdsToken(subAdminId) {
  return jwt.sign(
    { role: "kds", subAdminId: String(subAdminId) },
    process.env.JWT_SECRET,
    { expiresIn: "24h" }
  );
}

function createGuestToken(subAdminId, phone, userId) {
  return jwt.sign(
    {
      role: "guest",
      subAdminId: String(subAdminId),
      phone: String(phone),
      userId: userId ? String(userId) : undefined
    },
    process.env.JWT_SECRET,
    { expiresIn: "30d" }
  );
}

async function createPublicOrderFromCart({
  req,
  subAdmin,
  table,
  user,
  finalSubAdminId,
  finalOrderType,
  cart,
  address,
  custCoords,
  paymentMethod = "COD"
}) {
  if (finalOrderType === "Home Delivery") {
    if (subAdmin && subAdmin.deliveryRadius > 0) {
      let restLat = subAdmin.lat;
      let restLng = subAdmin.lng;
      if (!restLat || !restLng) {
        const restCoords = await geocodeAddress(subAdmin.address);
        if (restCoords) {
          restLat = restCoords.lat;
          restLng = restCoords.lng;
          subAdmin.lat = restLat;
          subAdmin.lng = restLng;
          await subAdmin.save();
        }
      }

      if (restLat && restLng) {
        let cLat = custCoords?.lat;
        let cLng = custCoords?.lng;
        if (!cLat || !cLng) {
          const cCoords = await geocodeAddress(address);
          if (cCoords) {
            cLat = cCoords.lat;
            cLng = cCoords.lng;
          }
        }

        if (!cLat || !cLng) {
          return {
            errorStatus: 400,
            errorMessage: "Unable to resolve customer coordinates for delivery distance calculation. Please select a valid address suggestion or use GPS."
          };
        }

        const distance = getHaversineDistance(restLat, restLng, cLat, cLng);
        if (distance > subAdmin.deliveryRadius) {
          return {
            errorStatus: 400,
            errorMessage: `Out of delivery range. Your location is ${distance.toFixed(2)} km away, which exceeds the restaurant's maximum delivery radius of ${subAdmin.deliveryRadius} km.`
          };
        }
      }
    }
  }

  // Validate item prices from database to prevent financial tampering
  const itemIds = cart.map((item) => item._id || item.id).filter(Boolean);
  const dbMenuItems = itemIds.length > 0 ? await MenuItem.findAll({
    where: {
      id: itemIds,
      subAdminId: finalSubAdminId
    }
  }) : [];
  const dbItemMap = new Map(dbMenuItems.map((m) => [m.id.toString(), m]));

  const items = [];
  for (const item of cart) {
    const itemId = String(item._id || item.id || "");
    const dbItem = dbItemMap.get(itemId);
    if (!dbItem) {
      return {
        errorStatus: 400,
        errorMessage: "One or more cart items are unavailable or invalid."
      };
    }
    items.push({
      _id: dbItem.id,
      id: dbItem.id,
      name: dbItem.name,
      quantity: Math.max(1, Math.min(999, parseInt(item.quantity, 10) || 1)),
      price: Number(dbItem.price),
      image: dbItem.image || ""
    });
  }

  const subtotal = Number(items.reduce((sum, item) => sum + (item.price * item.quantity), 0).toFixed(2));
  const sgstAmount = Number(((subtotal * (subAdmin?.sgstPercent || 0)) / 100).toFixed(2));
  const cgstAmount = Number(((subtotal * (subAdmin?.cgstPercent || 0)) / 100).toFixed(2));
  const deliveryCharges = finalOrderType === "Home Delivery" ? Number(subAdmin?.deliveryCharges || 0) : 0;
  const total = Number((subtotal + sgstAmount + cgstAmount + deliveryCharges).toFixed(2));
  const randomSuffix = Math.random().toString(36).substring(2, 5).toUpperCase();

  const newOrder = await Order.create({
    orderNumber: `ORD-${Date.now().toString().slice(-6)}-${randomSuffix}`,
    customerName: user.name,
    customerPhone: user.phone,
    status: subAdmin?.autoAcceptOrders === false ? "pending" : "preparing",
    orderType: finalOrderType,
    tableId: finalOrderType === "Dine In" ? table?.id : null,
    tableName: finalOrderType === "Dine In" ? table?.name || "" : "",
    deliveryAddress: finalOrderType === "Home Delivery" ? address || user.address || "" : "",
    items,
    subtotal,
    sgstAmount,
    cgstAmount,
    deliveryCharges,
    total,
    paymentMethod: finalOrderType === "Home Delivery" ? paymentMethod : "COD",
    paymentStatus: "pending",
    subAdminId: finalSubAdminId
  });

  if (finalOrderType === "Dine In" && table) {
    table.status = "occupied";
    await table.save();
  }

  invalidateOrdersCache(finalSubAdminId);
  if (req.io) {
    const room = finalSubAdminId.toString();
    const emitPayload = typeof newOrder.toJSON === "function" ? newOrder.toJSON() : { ...newOrder };
    emitPayload.source = "public_menu";
    if (table) {
      emitPayload.table = { id: table.id, name: table.name, tableType: table.tableType, code: table.code };
    }
    emitOrderEvent(req.io, room, "order_created", emitPayload);
  }
  const clientUrl = getClientUrl(req);
  const receiptUrl = `${clientUrl}/receipt/${newOrder.orderNumber || newOrder.id}`;
  whatsappManager
    .sendOrderInvoice(finalSubAdminId.toString(), user.phone, newOrder, subAdmin.name || "Store", receiptUrl)
    .catch((err) => console.error(err));

  return { order: newOrder };
}

function checkWaiterAuth(req, subAdmin) {
  const targetSubAdminId = subAdmin?.id || subAdmin;
  const requiresAuth =
    subAdmin && typeof subAdmin === "object"
      ? hasWaiterCredentials(subAdmin) || Boolean(subAdmin.waiterPin)
      : false;

  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
  if (!token) {
    if (requiresAuth) {
      return { ok: false, status: 401, message: "Waiter authentication required" };
    }
    return { ok: true, authenticated: false, isPrivileged: false };
  }
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    const isPrivileged =
      payload.role === "superadmin" ||
      (payload.role === "subadmin" && String(payload.id) === String(targetSubAdminId));
    const matches =
      isPrivileged ||
      (payload.role === "waiter" && String(payload.subAdminId) === String(targetSubAdminId));
    if (!matches) {
      return { ok: false, status: 403, message: "Unauthorized waiter token for this restaurant" };
    }
    return { ok: true, authenticated: true, isPrivileged, payload };
  } catch (_) {
    return { ok: false, status: 401, message: "Invalid or expired waiter token" };
  }
}

function emitOrderEvent(io, subAdminId, eventName, fullOrder) {
  if (!io || !subAdminId) return;
  const room = String(subAdminId);
  io.to(`admin:${room}`).emit(eventName, fullOrder);
  io.to(room).emit(eventName, sanitizePublicOrder(fullOrder));
}
import { getWaiterCredentials, hasWaiterCredentials } from "../lib/waiterCredentials.js";
import { getGlobalEnabledThemes } from "./authRoutes.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const getClientUrl = (req) => {
  if (process.env.CLIENT_URL) return process.env.CLIENT_URL.replace(/\/$/, "");
  const origin = req.get("origin") || req.get("referer");
  if (origin) {
    try {
      const u = new URL(origin);
      return `${u.protocol}//${u.host}`;
    } catch (_) {}
  }
  const host = req.get("host") || "localhost:5173";
  if (host.includes(":5000")) {
    return `http://${host.replace(":5000", ":5173")}`;
  }
  const proto = req.secure || req.headers["x-forwarded-proto"] === "https" ? "https" : "http";
  return `${proto}://${host}`;
};

const router = Router();

router.get("/restaurants", async (req, res, next) => {
  try {
    const subAdmins = await SubAdmin.findAll({ attributes: ["id", "name", "logo", "themeColor"] });
    return res.json(subAdmins);
  } catch (error) {
    return next(error);
  }
});

router.get("/restaurant/:slug", async (req, res, next) => {
  try {
    const slug = req.params.slug;
    const subAdmins = await SubAdmin.findAll({ attributes: ["id", "name", "logo", "themeColor"] });
    
    const restaurant = subAdmins.find(sa => {
      const saSlug = (sa.name || "store")
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
      return saSlug === slug;
    });

    if (!restaurant) {
      return res.status(404).json({ message: "Restaurant not found" });
    }

    res.json({
      name: restaurant.name,
      logo: restaurant.logo,
      themeColor: restaurant.themeColor || "#1d6f56"
    });
  } catch (error) {
    next(error);
  }
});

const publicCatalogCache = new Map();

export function invalidatePublicCatalogCache(subAdminId) {
  if (subAdminId) {
    publicCatalogCache.delete(subAdminId.toString());
  }
}

router.get("/menu/:tableId", async (req, res, next) => {
  try {
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRegex.test(req.params.tableId)) {
      return res.status(400).json({ message: "Invalid table ID format" });
    }

    const table = await Table.findOne({
      where: { id: req.params.tableId },
      include: [{
        model: SubAdmin,
        as: "subAdmin",
        attributes: ["id", "name", "address", "deliveryRadius", "lat", "lng", "themeColor", "publicMenuTheme", "logo", "enableDineIn", "enableTakeAway", "enableDelivery", "enableCOD", "sgstPercent", "cgstPercent", "deliveryCharges"]
      }]
    });

    if (!table || table.status === "inactive") {
      return res.status(404).json({ message: "Table not found" });
    }

    const occupierPhone = "";

    const subAdminIdStr = table.subAdminId.toString();
    const cachedCatalog = publicCatalogCache.get(subAdminIdStr);

    let catalogData = {};
    if (cachedCatalog && (Date.now() - cachedCatalog.timestamp < 30000)) {
      catalogData = cachedCatalog.data;
      res.setHeader("X-Cache", "HIT");
    } else {
      const [menuItems, banners, categories] = await Promise.all([
        MenuItem.findAll({
          where: { subAdminId: table.subAdminId },
          include: [{ model: Category, as: "category" }],
          order: [["createdAt", "DESC"]]
        }),
        Banner.findAll({
          where: { status: "active", subAdminId: table.subAdminId },
          order: [["createdAt", "DESC"]]
        }),
        Category.findAll({
          where: { subAdminId: table.subAdminId },
          order: [["name", "ASC"]]
        })
      ]);
      catalogData = { menuItems, banners, categories };
      publicCatalogCache.set(subAdminIdStr, { timestamp: Date.now(), data: catalogData });
      res.setHeader("X-Cache", "MISS");
    }

    const enabledThemes = await getGlobalEnabledThemes();
    if (table.subAdmin && !enabledThemes.includes(table.subAdmin.publicMenuTheme)) {
      table.subAdmin.publicMenuTheme = enabledThemes[0] || "food-app";
    }

    return res.json({ table, occupierPhone, ...catalogData });
  } catch (error) {
    return next(error);
  }
});

router.get("/menu-by-slug/:slug", async (req, res, next) => {
  try {
    const slug = req.params.slug;
    const subAdmins = await SubAdmin.findAll({ attributes: ["id", "name", "address", "deliveryRadius", "lat", "lng", "themeColor", "publicMenuTheme", "logo", "enableDineIn", "enableTakeAway", "enableDelivery", "enableCOD", "sgstPercent", "cgstPercent", "deliveryCharges"] });
    
    const subAdmin = subAdmins.find(sa => {
      const saSlug = (sa.name || "store").toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
      return saSlug === slug;
    });

    if (!subAdmin) {
      return res.status(404).json({ message: "Restaurant not found" });
    }

    const subAdminIdStr = subAdmin.id.toString();
    const cachedCatalog = publicCatalogCache.get(subAdminIdStr);

    let catalogData = {};
    if (cachedCatalog && (Date.now() - cachedCatalog.timestamp < 30000)) {
      catalogData = cachedCatalog.data;
      res.setHeader("X-Cache", "HIT");
    } else {
      const [menuItems, banners, categories] = await Promise.all([
        MenuItem.findAll({
          where: { subAdminId: subAdmin.id },
          include: [{ model: Category, as: "category" }],
          order: [["createdAt", "DESC"]]
        }),
        Banner.findAll({
          where: { status: "active", subAdminId: subAdmin.id },
          order: [["createdAt", "DESC"]]
        }),
        Category.findAll({
          where: { subAdminId: subAdmin.id },
          order: [["name", "ASC"]]
        })
      ]);
      catalogData = { menuItems, banners, categories };
      publicCatalogCache.set(subAdminIdStr, { timestamp: Date.now(), data: catalogData });
      res.setHeader("X-Cache", "MISS");
    }

    const enabledThemes = await getGlobalEnabledThemes();
    if (!enabledThemes.includes(subAdmin.publicMenuTheme)) {
      subAdmin.publicMenuTheme = enabledThemes[0] || "food-app";
    }

    return res.json({ 
      table: { subAdmin }, 
      occupierPhone: "", 
      ...catalogData 
    });
  } catch (error) {
    return next(error);
  }
});

// Short-lived public-menu OTPs. They are scoped to the restaurant as well as
// the phone number so a code cannot be reused at another restaurant.
const otpStore = new Map();
const otpSendCooldown = new Map();

const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_COOLDOWN_MS = 30 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const normalisePhone = (phone) => String(phone || "").replace(/\D/g, "");
const otpKey = (subAdminId, phone) => `${subAdminId}:${normalisePhone(phone)}`;

const otpCleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [k, v] of otpStore.entries()) {
    if (!v || v.expiresAt <= now) otpStore.delete(k);
  }
  for (const [k, ts] of otpSendCooldown.entries()) {
    if (now - ts > OTP_COOLDOWN_MS * 2) otpSendCooldown.delete(k);
  }
}, 5 * 60 * 1000);
if (otpCleanupTimer.unref) otpCleanupTimer.unref();

router.post("/send-otp", async (req, res, next) => {
  try {
    const { phone, tableId, subAdminId } = req.body;
    const normalisedPhone = normalisePhone(phone);
    if (normalisedPhone.length < 8 || normalisedPhone.length > 15) {
      return res.status(400).json({ message: "Enter a valid phone number" });
    }

    let sentViaWhatsapp = false;
    let restaurantId = subAdminId;
    
    if (tableId) {
      const table = await Table.findByPk(tableId);
      if (table) restaurantId = table.subAdminId;
    }

    if (!restaurantId) {
      return res.status(400).json({ message: "Invalid table or restaurant ID" });
    }

    const subAdmin = await SubAdmin.findByPk(restaurantId);
    if (!subAdmin || !subAdmin.whatsAppConnected) {
      return res.status(400).json({ message: "Something went wrong. This restaurant is currently not accepting online orders." });
    }

    const key = otpKey(subAdmin.id, normalisedPhone);
    const lastSent = otpSendCooldown.get(key) || 0;
    const waitMs = OTP_COOLDOWN_MS - (Date.now() - lastSent);
    if (waitMs > 0) {
      return res.status(429).json({ message: `Please wait ${Math.ceil(waitMs / 1000)}s before requesting another OTP.` });
    }
    otpSendCooldown.set(key, Date.now());

    const otp = crypto.randomInt(100000, 1000000).toString();
    otpStore.set(key, {
      otp,
      expiresAt: Date.now() + OTP_TTL_MS,
      attempts: 0,
    });

    try {
      await whatsappManager.sendOTP(subAdmin.id.toString(), normalisedPhone, otp);
      sentViaWhatsapp = true;
    } catch (err) {
      console.error(`Failed to send WhatsApp OTP via subadmin ${subAdmin.id}:`, err);
    }

    if (!sentViaWhatsapp) {
      console.log(`Mock OTP sent to ${normalisedPhone}: ${otp}`);
    }

    return res.json({ 
      message: "OTP sent successfully",
      sentViaWhatsapp
    });
  } catch (error) {
    return next(error);
  }
});

router.post("/verify-otp", async (req, res, next) => {
  try {
    const { phone, otp, tableId, subAdminId, cart, orderType = "Dine In", address, custCoords, paymentMethod = "COD" } = req.body;
    const normalisedPhone = normalisePhone(phone);

    if (!normalisedPhone || !otp) {
      return res.status(400).json({ message: "Phone and OTP are required" });
    }

    let finalSubAdminId = subAdminId || null;
    let table = null;
    if (tableId) {
      table = await Table.findByPk(tableId);
      if (table) {
        finalSubAdminId = table.subAdminId;
      }
    }

    if (!finalSubAdminId) {
      return res.status(400).json({ message: "Invalid table or restaurant ID" });
    }

    // A room QR identifies where the guest is staying, so it always creates a
    // Dine In order. This also prevents a crafted request from changing it to
    // takeaway or delivery.
    const finalOrderType = table?.tableType === "room" ? "Dine In" : orderType;

    const key = otpKey(finalSubAdminId, normalisedPhone);
    const storedOtp = otpStore.get(key);
    if (!storedOtp || storedOtp.expiresAt <= Date.now()) {
      otpStore.delete(key);
      return res.status(400).json({ message: "Invalid or expired OTP" });
    }
    if (storedOtp.otp !== String(otp).trim()) {
      storedOtp.attempts = (storedOtp.attempts || 0) + 1;
      if (storedOtp.attempts >= OTP_MAX_ATTEMPTS) {
        otpStore.delete(key);
        return res.status(429).json({ message: "Too many invalid attempts. Please request a new OTP." });
      }
      return res.status(400).json({ message: "Invalid or expired OTP" });
    }

    otpStore.delete(key);

    const subAdmin = await SubAdmin.findByPk(finalSubAdminId);
    if (!subAdmin) {
      return res.status(400).json({ message: "Store not found" });
    }
    if (!subAdmin.whatsAppConnected) {
      return res.status(400).json({ message: "Something went wrong. This restaurant is currently not accepting online orders." });
    }

    let user = await User.findOne({ where: { phone: normalisedPhone, subAdminId: finalSubAdminId } });
    if (!user) {
      user = await User.create({
        name: `Guest ${normalisedPhone.substring(Math.max(0, normalisedPhone.length - 4))}`,
        phone: normalisedPhone,
        email: `${normalisedPhone}@guest.local`,
        subAdminId: finalSubAdminId,
        address: finalOrderType === "Home Delivery" && address ? address : ""
      });
    } else if (finalOrderType === "Home Delivery" && address) {
      user.address = address;
      await user.save();
    }

    let newOrder = null;
    if (cart && Array.isArray(cart) && cart.length > 0) {
      const result = await createPublicOrderFromCart({
        req,
        subAdmin,
        table,
        user,
        finalSubAdminId,
        finalOrderType,
        cart,
        address,
        custCoords,
        paymentMethod
      });
      if (result.errorStatus) {
        return res.status(result.errorStatus).json({ message: result.errorMessage });
      }
      newOrder = result.order;
    }

    const guestToken = createGuestToken(finalSubAdminId, user.phone, user.id);
    return res.json({ message: "OTP verified successfully", user, order: newOrder, guestToken });
  } catch (error) {
    return next(error);
  }
});

router.post("/place-order", async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!token) {
      return res.status(401).json({
        message: "Phone verification is required before placing an order. Please login once with OTP."
      });
    }

    let payload;
    try {
      payload = jwt.verify(token, process.env.JWT_SECRET);
    } catch {
      return res.status(401).json({
        message: "Your session has expired. Please verify your phone number again."
      });
    }

    if (!payload || payload.role !== "guest" || !payload.phone || !payload.subAdminId) {
      return res.status(401).json({
        message: "Invalid guest session. Please verify your phone number again."
      });
    }

    const { tableId, subAdminId, cart, orderType = "Dine In", address, custCoords, paymentMethod = "COD" } = req.body;
    if (!cart || !Array.isArray(cart) || cart.length === 0) {
      return res.status(400).json({ message: "Cart is empty." });
    }

    let finalSubAdminId = subAdminId || payload.subAdminId;
    let table = null;
    if (tableId) {
      table = await Table.findByPk(tableId);
      if (table) {
        finalSubAdminId = table.subAdminId;
      }
    }

    if (!finalSubAdminId || String(payload.subAdminId) !== String(finalSubAdminId)) {
      return res.status(401).json({
        message: "Session does not match this restaurant. Please verify your phone number again."
      });
    }

    const subAdmin = await SubAdmin.findByPk(finalSubAdminId);
    if (!subAdmin) {
      return res.status(400).json({ message: "Store not found" });
    }
    if (!subAdmin.whatsAppConnected) {
      return res.status(400).json({ message: "Something went wrong. This restaurant is currently not accepting online orders." });
    }

    const finalOrderType = table?.tableType === "room" ? "Dine In" : orderType;
    const normalisedPhone = normalisePhone(payload.phone);

    let user = await User.findOne({ where: { phone: normalisedPhone, subAdminId: finalSubAdminId } });
    if (!user) {
      user = await User.create({
        name: `Guest ${normalisedPhone.substring(Math.max(0, normalisedPhone.length - 4))}`,
        phone: normalisedPhone,
        email: `${normalisedPhone}@guest.local`,
        subAdminId: finalSubAdminId,
        address: finalOrderType === "Home Delivery" && address ? address : ""
      });
    } else if (finalOrderType === "Home Delivery" && address) {
      user.address = address;
      await user.save();
    }

    const result = await createPublicOrderFromCart({
      req,
      subAdmin,
      table,
      user,
      finalSubAdminId,
      finalOrderType,
      cart,
      address,
      custCoords,
      paymentMethod
    });
    if (result.errorStatus) {
      return res.status(result.errorStatus).json({ message: result.errorMessage });
    }

    return res.json({ message: "Order placed successfully", user, order: result.order });
  } catch (error) {
    return next(error);
  }
});

router.get("/orders/:phone", async (req, res, next) => {
  try {
    const normalisedPhone = normalisePhone(req.params.phone);
    if (normalisedPhone.length < 8 || normalisedPhone.length > 15) {
      return res.status(400).json({ message: "A valid phone number is required" });
    }
    const orders = await Order.findAll({
      where: { customerPhone: normalisedPhone },
      order: [["createdAt", "DESC"]]
    });
    return res.json(orders);
  } catch (error) {
    return next(error);
  }
});

// GET /api/public/receipt/:orderId - Fetch full digital receipt for customer
router.get("/receipt/:orderId", async (req, res, next) => {
  try {
    const { orderId } = req.params;
    if (!orderId) {
      return res.status(400).json({ message: "Order ID is required" });
    }

    const cleanId = String(orderId).trim();
    const rawNumber = cleanId.replace(/^(ORD-|#ORD-|#)/i, "");
    let order = null;

    // 1. If valid UUID, look up by primary key
    const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanId);
    if (isUUID) {
      order = await Order.findByPk(cleanId);
    }

    // 2. Look up by orderNumber (with or without ORD- prefix, case-insensitive)
    if (!order) {
      order = await Order.findOne({
        where: {
          [Op.or]: [
            { orderNumber: cleanId },
            { orderNumber: cleanId.toUpperCase() },
            { orderNumber: `ORD-${rawNumber}` },
            { orderNumber: rawNumber }
          ]
        }
      });
    }

    // 3. Fallback: try findByPk directly if not already tried
    if (!order && !isUUID) {
      try {
        order = await Order.findByPk(cleanId);
      } catch (_) {}
    }

    if (!order) {
      return res.status(404).json({ message: "Digital receipt not found for this order" });
    }

    const subAdmin = await SubAdmin.findByPk(order.subAdminId, {
      attributes: ["id", "name", "address", "phone", "logo", "themeColor", "sgstPercent", "cgstPercent"]
    });

    let table = null;
    if (order.tableId) {
      table = await Table.findByPk(order.tableId, {
        attributes: ["id", "name", "tableType", "code"]
      });
    }

    const payload = typeof order.toJSON === "function" ? order.toJSON() : { ...order };
    payload.restaurant = subAdmin ? (typeof subAdmin.toJSON === "function" ? subAdmin.toJSON() : subAdmin) : null;
    payload.table = table ? (typeof table.toJSON === "function" ? table.toJSON() : table) : null;

    return res.json(payload);
  } catch (error) {
    return next(error);
  }
});

router.get("/autocomplete", async (req, res, next) => {
  try {
    const { input } = req.query;
    if (!input) {
      return res.json({ predictions: [] });
    }
    const apiKey = process.env.GOOGLE_PLACES_API_KEY;
    if (!apiKey) {
      console.warn("GOOGLE_PLACES_API_KEY is not configured.");
      return res.json({ predictions: [] });
    }

    const response = await fetch(
      `https://maps.googleapis.com/maps/api/place/autocomplete/json?input=${encodeURIComponent(
        input
      )}&key=${apiKey}&language=en`
    );
    const data = await response.json();
    return res.json(data);
  } catch (error) {
    return next(error);
  }
});

router.get("/place-details", async (req, res, next) => {
  try {
    const { place_id } = req.query;
    if (!place_id) {
      return res.status(400).json({ message: "place_id is required" });
    }
    const apiKey = process.env.GOOGLE_PLACES_API_KEY;
    if (!apiKey) {
      console.warn("GOOGLE_PLACES_API_KEY is not configured.");
      return res.status(500).json({ message: "Google Places API is not configured on the server." });
    }

    const response = await fetch(
      `https://maps.googleapis.com/maps/api/place/details/json?place_id=${encodeURIComponent(
        place_id
      )}&key=${apiKey}&language=en`
    );
    const data = await response.json();
    return res.json(data);
  } catch (error) {
    return next(error);
  }
});

// GET /api/public/kds/:subAdminId - Fetch active orders for a particular subadmin KDS / Queue screen (supports UUID or shortCode)
router.get("/kds/:subAdminId", async (req, res, next) => {
  try {
    const rawRef = String(req.params.subAdminId || "").trim();
    if (!isValidRestaurantRef(rawRef)) {
      return res.status(400).json({ message: "Invalid restaurant ID or code" });
    }
    const subAdmin = await resolveSubAdminByIdOrCode(rawRef, ["id", "shortCode", "name", "themeColor", "logo", "orderTone"]);
    if (!subAdmin) {
      return res.status(404).json({ message: "Restaurant not found" });
    }
    const resolvedId = subAdmin.id;

    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000); // 24 hours for completed orders
    const activeStatuses = ["pending", "Pending", "PENDING", "preparing", "Preparing", "PREPARING"];
    const completedStatuses = ["completed", "Completed", "COMPLETED"];

    const orders = await Order.findAll({
      where: {
        subAdminId: resolvedId,
        [Op.or]: [
          { status: { [Op.in]: activeStatuses } },
          {
            status: { [Op.in]: completedStatuses },
            createdAt: { [Op.gte]: cutoff }
          }
        ]
      },
      include: [
        {
          model: Table,
          as: "table",
          attributes: ["id", "name", "tableType", "code"],
          required: false
        }
      ],
      order: [["createdAt", "ASC"]]
    });

    const sanitizedOrders = orders.map(sanitizePublicOrder);
    const kdsToken = createKdsToken(resolvedId);
    return res.json({ subAdmin, orders: sanitizedOrders, kdsToken });
  } catch (error) {
    return next(error);
  }
});

// POST /api/public/orders/:orderId/status - Update order status (KDS / Admin action)
router.post("/orders/:orderId/status", async (req, res, next) => {
  try {
    const { orderId } = req.params;
    const { status: rawStatus } = req.body;
    const status = String(rawStatus || "").trim().toLowerCase();
    if (!["pending", "preparing", "completed", "cancelled"].includes(status)) {
      return res.status(400).json({ message: "Invalid status" });
    }

    if (!UUID_REGEX.test(orderId)) {
      return res.status(400).json({ message: "Invalid order ID format" });
    }

    const order = await Order.findByPk(orderId);
    if (!order) {
      return res.status(404).json({ message: "Order not found" });
    }

    // Verify caller holds a valid scoped JWT (superadmin, subadmin, waiter, or KDS).
    // Cancelling an order strictly requires superadmin, subadmin, or waiter token (never KDS).
    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
    let isAuthorized = false;

    if (token) {
      try {
        const payload = jwt.verify(token, process.env.JWT_SECRET);
        if (payload) {
          const isStaff =
            payload.role === "superadmin" ||
            (payload.role === "subadmin" && String(payload.id) === String(order.subAdminId)) ||
            (payload.role === "waiter" && String(payload.subAdminId) === String(order.subAdminId));
          const isKds =
            payload.role === "kds" &&
            String(payload.subAdminId) === String(order.subAdminId) &&
            status !== "cancelled";
          if (isStaff || isKds) {
            isAuthorized = true;
          }
        }
      } catch (e) {}
    }

    if (!isAuthorized) {
      return res.status(403).json({ message: "Unauthorized to update this order status" });
    }

    const previousStatus = String(order.status || "").trim().toLowerCase();
    order.status = status;
    await order.save();

    // Auto-release table if completed or cancelled
    if (order.tableId && ["completed", "cancelled"].includes(status)) {
      const released = await releaseTableIfIdle(order.tableId, order.subAdminId, order.id);
      if (released) {
        invalidatePublicCatalogCache(order.subAdminId);
        if (req.io) {
          const room = order.subAdminId.toString();
          req.io.to(`admin:${room}`).to(room).emit("catalog_updated");
        }
      }
    }

    invalidateOrdersCache(order.subAdminId);

    if (req.io) {
      emitOrderEvent(req.io, order.subAdminId, "order_updated", order);
    }

    notifyOrderReady({ req, order, previousStatus }).catch((err) =>
      console.error("notifyOrderReady error:", err.message)
    );

    return res.json(sanitizePublicOrder(order));
  } catch (error) {
    return next(error);
  }
});




// POST /api/public/call-waiter - Notify subadmin that a table needs assistance
router.post("/call-waiter", async (req, res, next) => {
  try {
    const { tableId } = req.body;
    if (!tableId) {
      return res.status(400).json({ message: "Table ID is required" });
    }

    const table = await Table.findByPk(tableId);
    if (!table) {
      return res.status(404).json({ message: "Table not found" });
    }

    if (req.io) {
      const room = table.subAdminId.toString();
      req.io.to(`admin:${room}`).to(room).emit("waiter_called", {
        tableId: table.id,
        tableName: table.name,
        timestamp: new Date()
      });
    }

    return res.json({ message: "Waiter has been notified!" });
  } catch (error) {
    return next(error);
  }
});

router.post("/book-table", async (req, res, next) => {
  try {
    const { subAdminId, customerName, customerPhone, date, time, partySize, items, specialRequests } = req.body;

    if (!subAdminId || !customerName || !customerPhone || !date || !time) {
      return res.status(400).json({ message: "Missing required booking details" });
    }

    const bookingNumber = `BK-${Math.floor(10000 + Math.random() * 90000)}`;

    let verifiedItems = [];
    let subtotal = 0;
    if (items && Array.isArray(items) && items.length > 0) {
      const itemIds = items.map(i => i._id || i.id).filter((id) => id && UUID_REGEX.test(String(id)));
      const dbMenuItems = itemIds.length > 0 ? await MenuItem.findAll({
        where: { id: itemIds, subAdminId }
      }) : [];
      const dbItemMap = new Map(dbMenuItems.map(m => [m.id.toString(), m]));
      verifiedItems = [];
      for (const i of items) {
        const key = String(i._id || i.id || "");
        const dbItem = dbItemMap.get(key);
        if (!dbItem) {
          return res.status(400).json({ message: "One or more booking items are unavailable or invalid." });
        }
        const qty = Math.max(1, Math.min(999, parseInt(i.quantity, 10) || 1));
        verifiedItems.push({
          _id: dbItem.id,
          id: dbItem.id,
          name: dbItem.name,
          quantity: qty,
          price: Number(dbItem.price),
          instructions: typeof i.instructions === "string" ? i.instructions.slice(0, 300) : ""
        });
      }
      subtotal = Number(verifiedItems.reduce((sum, item) => sum + (item.price * item.quantity), 0).toFixed(2));
    }

    const total = subtotal;

    const newBooking = await Booking.create({
      bookingNumber,
      customerName,
      customerPhone,
      date,
      time,
      partySize: parseInt(partySize, 10) || 1,
      items: sanitizeOrderItems(verifiedItems),
      subtotal,
      total,
      specialRequests: specialRequests || "",
      subAdminId,
      status: "pending"
    });

    if (req.io) {
      // Only emit booking PII to authenticated admin rooms
      req.io.to(`admin:${subAdminId.toString()}`).emit("booking_created", newBooking);
    }
    res.json({ message: "Booking placed successfully", booking: newBooking });
  } catch (error) {
    console.error("Book Table Error:", error);
    next(error);
  }
});

router.get("/bookings/:phone", async (req, res, next) => {
  try {
    const normalisedPhone = normalisePhone(req.params.phone);
    if (normalisedPhone.length < 8 || normalisedPhone.length > 15) {
      return res.status(400).json({ message: "A valid phone number is required" });
    }
    const bookings = await Booking.findAll({
      where: { customerPhone: normalisedPhone },
      order: [["createdAt", "DESC"]]
    });
    return res.json(bookings);
  } catch (error) {
    return next(error);
  }
});

const waiterCache = new Map();

export function invalidateWaiterCache(subAdminId) {
  if (subAdminId) waiterCache.delete(subAdminId.toString());
}

// GET /api/public/waiter/:subAdminId - Fetch tables, categories, menu items for Waiter App (supports UUID or shortCode)
router.get("/waiter/:subAdminId", async (req, res, next) => {
  try {
    const rawRef = String(req.params.subAdminId || "").trim();
    if (!isValidRestaurantRef(rawRef)) {
      return res.status(400).json({ message: "Invalid restaurant ID or code" });
    }
    const now = Date.now();
    const refSubAdmin = await resolveSubAdminByIdOrCode(rawRef, [
      "id",
      "shortCode",
      "name",
      "themeColor",
      "logo",
      "sgstPercent",
      "cgstPercent",
      "waiterPin",
      "waiterName",
      "waiterPassword",
      "waiters",
    ]);
    if (!refSubAdmin) {
      return res.status(404).json({ message: "Restaurant not found" });
    }
    const resolvedId = refSubAdmin.id;
    const cached = waiterCache.get(resolvedId);
    if (cached && cached.expiresAt > now) {
      return res.json(cached.data);
    }

    const [tables, categories, menuItems] = await Promise.all([
      Table.findAll({
        where: { subAdminId: resolvedId, status: { [Op.ne]: "inactive" } },
        attributes: ["id", "_id", "name", "status"],
        order: [["name", "ASC"]]
      }),
      Category.findAll({
        where: { subAdminId: resolvedId },
        attributes: ["id", "_id", "name"],
        order: [["name", "ASC"]]
      }),
      MenuItem.findAll({
        where: { subAdminId: resolvedId, available: true },
        attributes: ["id", "_id", "name", "price", "image", "description", "categoryId"],
        order: [["createdAt", "DESC"]]
      })
    ]);
    const subAdmin = refSubAdmin;

    if (!subAdmin) {
      return res.status(404).json({ message: "Restaurant not found" });
    }

    // Check credentials on raw Sequelize model BEFORE toJSON() strips sensitive fields
    const hasCreds = hasWaiterCredentials(subAdmin);
    const hasPin = !hasCreds && !!subAdmin.waiterPin;
    const subAdminData = subAdmin.toJSON();
    subAdminData.hasWaiterCredentials = hasCreds;
    // Keep existing PIN setups working until the restaurant creates name/password credentials.
    subAdminData.hasWaiterPin = hasPin;
    delete subAdminData.waiterPin;
    delete subAdminData.waiterName;
    delete subAdminData.waiterPassword;
    delete subAdminData.waiters;
    if (subAdminData.logo && subAdminData.logo.length > 2000) {
      subAdminData.logo = ""; // Omit massive base64 image strings to ensure fast response times
    }

    const responseData = { subAdmin: subAdminData, tables, categories, menuItems };
    waiterCache.set(resolvedId, { data: responseData, expiresAt: now + 30000 });
    return res.json(responseData);
  } catch (error) {
    return next(error);
  }
});

// POST /api/public/verify-waiter-login - Verify Waiter POS credentials
router.post("/verify-waiter-login", async (req, res, next) => {
  try {
    const { subAdminId, name, password } = req.body;
    if (!subAdminId || !name || !password) {
      return res.status(400).json({ success: false, message: "Name and password are required" });
    }

    const subAdmin = await SubAdmin.findByPk(subAdminId).catch(() => null);
    const waiter = getWaiterCredentials(subAdmin).find(
      (credential) => credential.name.toLocaleLowerCase() === String(name).trim().toLocaleLowerCase()
    );
    const matchesPassword = waiter ? await bcrypt.compare(String(password), waiter.password) : false;

    if (!matchesPassword) {
      return res.status(401).json({ success: false, message: "Incorrect waiter name or password" });
    }

    const token = createWaiterToken(subAdmin.id, waiter.name);
    return res.json({ success: true, waiterName: waiter.name, token });
  } catch (error) {
    return next(error);
  }
});

// POST /api/public/verify-waiter-pin - Verify Waiter POS PIN
router.post("/verify-waiter-pin", pinRateLimiter, async (req, res, next) => {
  try {
    const { subAdminId, pin } = req.body;
    if (!subAdminId || !pin) {
      return res.status(400).json({ success: false, message: "Missing required fields" });
    }
    if (!UUID_REGEX.test(String(subAdminId))) {
      return res.status(400).json({ success: false, message: "Invalid restaurant ID format" });
    }
    const subAdmin = await SubAdmin.findByPk(subAdminId).catch(() => null);
    if (!subAdmin) {
      return res.status(400).json({ success: false, message: "Restaurant not found" });
    }
    if (hasWaiterCredentials(subAdmin)) {
      return res.status(400).json({ success: false, message: "Use the waiter name and password to sign in" });
    }
    const storedPin = String(subAdmin.waiterPin || "");
    const pinMatches = storedPin
      ? storedPin.startsWith("$2")
        ? await bcrypt.compare(String(pin), storedPin)
        : safeCompare(storedPin, String(pin))
      : false;
    if (pinMatches) {
      const token = createWaiterToken(subAdmin.id, "PIN Waiter");
      return res.json({ success: true, token });
    }
    return res.status(400).json({ success: false, message: "Incorrect PIN" });
  } catch (error) {
    return next(error);
  }
});

// POST /api/public/waiter/order - Place a manual order via Waiter App
router.post("/waiter/order", async (req, res, next) => {
  try {
    const { subAdminId, tableId, tableName, orderType, cart, customerName, customerPhone, notes } = req.body;

    if (!subAdminId || !cart || !Array.isArray(cart) || cart.length === 0) {
      return res.status(400).json({ message: "Cart items and restaurant ID are required" });
    }
    if (!UUID_REGEX.test(subAdminId)) {
      return res.status(400).json({ message: "Invalid restaurant ID format" });
    }

    const subAdmin = await SubAdmin.findByPk(subAdminId);
    if (!subAdmin) {
      return res.status(404).json({ message: "Restaurant not found" });
    }
    const authCheck = checkWaiterAuth(req, subAdmin);
    if (!authCheck.ok) {
      return res.status(authCheck.status).json({ message: authCheck.message });
    }

    const isDineIn = orderType === "Dine In";
    let finalTableId = isDineIn && tableId ? tableId : null;
    let finalTableName = isDineIn ? (tableName || "Dine In") : (orderType || "Take Away");

    if (finalTableId) {
      const tableObj = UUID_REGEX.test(String(finalTableId))
        ? await Table.findOne({ where: { id: finalTableId, subAdminId } })
        : null;
      if (tableObj) {
        finalTableName = tableObj.name;
        await Table.update({ status: "occupied" }, { where: { id: finalTableId, subAdminId } }).catch(() => {});
      } else {
        finalTableId = null;
        finalTableName = "Dine In";
      }
    }

    // Re-verify item prices against MenuItem DB to prevent client price tampering
    const itemIds = cart.map(i => i._id || i.id).filter((id) => id && UUID_REGEX.test(String(id)));
    const dbMenuItems = itemIds.length > 0 ? await MenuItem.findAll({
      where: { id: itemIds, subAdminId }
    }) : [];
    const dbItemMap = new Map(dbMenuItems.map(m => [m.id.toString(), m]));

    const rawItems = [];
    for (const i of cart) {
      const key = String(i._id || i.id || "");
      const dbItem = dbItemMap.get(key);
      if (!dbItem && !authCheck.isPrivileged) {
        return res.status(400).json({ message: "One or more cart items are invalid or unavailable." });
      }
      const quantity = Math.max(1, Math.min(999, parseInt(i.quantity, 10) || 1));
      const price = dbItem ? Number(dbItem.price) : Math.max(0, Number(i.price) || 0);
      rawItems.push({
        _id: dbItem ? dbItem.id : (i._id || i.id),
        name: dbItem ? dbItem.name : String(i.name || "Custom Item").slice(0, 120),
        quantity,
        price,
        instructions: typeof i.instructions === "string" ? i.instructions.slice(0, 300) : ""
      });
    }
    const formattedItems = sanitizeOrderItems(rawItems);

    const subtotal = Number(formattedItems.reduce((sum, item) => sum + (item.price * item.quantity), 0).toFixed(2));
    const sgstAmount = Number(((subtotal * (subAdmin.sgstPercent || 0)) / 100).toFixed(2));
    const cgstAmount = Number(((subtotal * (subAdmin.cgstPercent || 0)) / 100).toFixed(2));
    const total = Number((subtotal + sgstAmount + cgstAmount).toFixed(2));

    const orderNumber = `ORD-${Date.now().toString().slice(-5)}-${crypto.randomInt(100, 999)}`;
    const safePhone = typeof customerPhone === "string" ? customerPhone.trim() : "";
    const safeName = typeof customerName === "string" ? customerName.trim() : "";

    if (safePhone && safePhone !== "9999999999") {
      await User.findOrCreate({
        where: { subAdminId, phone: safePhone },
        defaults: {
          subAdminId,
          name: safeName || "Guest",
          phone: safePhone,
          email: `${safePhone}@guest.local`,
          status: "active"
        }
      });
    }

    const newOrder = await Order.create({
      orderNumber,
      customerName: safeName || "Walk-in Guest",
      customerPhone: safePhone,
      status: "preparing",
      orderType: orderType || "Dine In",
      items: formattedItems,
      subtotal,
      sgstAmount,
      cgstAmount,
      total,
      tableId: finalTableId,
      tableName: finalTableName,
      subAdminId,
      notes: notes || "Placed by Waiter POS"
    });

    invalidateWaiterCache(subAdminId);
    invalidateOrdersCache(subAdminId);

    if (req.io) {
      const emitPayload = typeof newOrder.toJSON === "function" ? newOrder.toJSON() : { ...newOrder };
      emitPayload.source = "waiter";
      if (finalTableId) {
        const t = await Table.findByPk(finalTableId);
        if (t) {
          emitPayload.table = { id: t.id, name: t.name, tableType: t.tableType, code: t.code };
        }
      }
      emitOrderEvent(req.io, subAdminId.toString(), "order_created", emitPayload);
      req.io.to(`admin:${subAdminId.toString()}`).to(subAdminId.toString()).emit("catalog_updated");
    }

    if (customerPhone && customerPhone !== "9999999999" && subAdmin && subAdmin.whatsAppConnected) {
      const clientUrl = getClientUrl(req);
      const receiptUrl = `${clientUrl}/receipt/${newOrder.orderNumber || newOrder.id}`;
      whatsappManager.sendOrderInvoice(
        subAdminId.toString(),
        customerPhone,
        newOrder,
        subAdmin.name || "Store",
        receiptUrl
      ).catch(err => console.error("Waiter order WhatsApp digital receipt error:", err));
    }

    return res.json({ message: "Order placed successfully!", order: newOrder });
  } catch (error) {
    return next(error);
  }
});

// PUT /api/public/waiter/order/:orderId - Update an existing order via Waiter App
router.put("/waiter/order/:orderId", async (req, res, next) => {
  try {
    const { orderId } = req.params;
    const { subAdminId, cart, tableId, tableName, orderType, customerName, customerPhone, notes } = req.body;

    if (!subAdminId || !cart || !Array.isArray(cart) || cart.length === 0) {
      return res.status(400).json({ message: "Cart items and restaurant ID are required" });
    }
    if (!UUID_REGEX.test(orderId) || !UUID_REGEX.test(subAdminId)) {
      return res.status(400).json({ message: "Invalid order or restaurant ID format" });
    }
    const subAdmin = await SubAdmin.findByPk(subAdminId);
    if (!subAdmin) {
      return res.status(404).json({ message: "Restaurant not found" });
    }
    const authCheck = checkWaiterAuth(req, subAdmin);
    if (!authCheck.ok) {
      return res.status(authCheck.status).json({ message: authCheck.message });
    }

    const order = await Order.findOne({ where: { id: orderId, subAdminId } });
    if (!order) {
      return res.status(404).json({ message: "Order not found" });
    }

    const finalOrderType = orderType || order.orderType || "Dine In";
    const isDineIn = finalOrderType === "Dine In";
    const previousTableId = order.tableId;
    let finalTableId = isDineIn ? (tableId !== undefined ? (tableId || null) : order.tableId) : null;
    let finalTableName = isDineIn ? (tableName || order.tableName || "Dine In") : finalOrderType;

    if (isDineIn && finalTableId) {
      const tableObj = UUID_REGEX.test(String(finalTableId))
        ? await Table.findOne({ where: { id: finalTableId, subAdminId } })
        : null;
      if (tableObj) {
        finalTableName = tableObj.name;
        await Table.update({ status: "occupied" }, { where: { id: finalTableId, subAdminId } }).catch(() => {});
      } else {
        finalTableId = null;
        finalTableName = "Dine In";
      }
    }

    // Release old table safely if order moved off it or changed away from Dine In
    if (previousTableId && String(previousTableId) !== String(finalTableId || "")) {
      await releaseTableIfIdle(previousTableId, subAdminId, orderId);
    }

    // Re-verify item prices from MenuItem DB to prevent price tampering
    const itemIds = cart.map(i => i._id || i.id).filter((id) => id && UUID_REGEX.test(String(id)));
    const dbMenuItems = itemIds.length > 0 ? await MenuItem.findAll({
      where: { id: itemIds, subAdminId }
    }) : [];
    const dbItemMap = new Map(dbMenuItems.map(m => [m.id.toString(), m]));

    const rawItems = [];
    for (const i of cart) {
      const key = String(i._id || i.id || "");
      const dbItem = dbItemMap.get(key);
      if (!dbItem && !authCheck.isPrivileged) {
        return res.status(400).json({ message: "One or more cart items are invalid or unavailable." });
      }
      const quantity = Math.max(1, Math.min(999, parseInt(i.quantity, 10) || 1));
      const price = dbItem ? Number(dbItem.price) : Math.max(0, Number(i.price) || 0);
      rawItems.push({
        _id: dbItem ? dbItem.id : (i._id || i.id),
        name: dbItem ? dbItem.name : String(i.name || "Custom Item").slice(0, 120),
        quantity,
        price,
        instructions: typeof i.instructions === "string" ? i.instructions.slice(0, 300) : ""
      });
    }
    const formattedItems = sanitizeOrderItems(rawItems);

    const subtotal = Number(formattedItems.reduce((sum, item) => sum + (item.price * item.quantity), 0).toFixed(2));
    const sgstAmount = Number(((subtotal * (subAdmin.sgstPercent || 0)) / 100).toFixed(2));
    const cgstAmount = Number(((subtotal * (subAdmin.cgstPercent || 0)) / 100).toFixed(2));
    const total = Number((subtotal + sgstAmount + cgstAmount).toFixed(2));

    await Order.update({
      items: formattedItems,
      subtotal,
      sgstAmount,
      cgstAmount,
      total,
      tableId: finalTableId,
      tableName: finalTableName,
      orderType: finalOrderType,
      ...(typeof customerName === "string" ? { customerName: customerName.trim() || order.customerName } : {}),
      ...(typeof customerPhone === "string" ? { customerPhone: customerPhone.trim() } : {})
    }, { where: { id: orderId, subAdminId } });

    const updatedOrder = await Order.findOne({
      where: { id: orderId, subAdminId },
      include: [
        { model: Table, as: "table", attributes: ["name", "code", "tableType"] },
        { model: DeliveryAgent, as: "deliveryAgent", attributes: ["id", "name", "phone", "status", "vehicleDetails"] }
      ]
    });

    invalidateWaiterCache(subAdminId);
    invalidateOrdersCache(subAdminId);

    if (req.io) {
      const emitPayload = typeof updatedOrder.toJSON === "function" ? updatedOrder.toJSON() : { ...updatedOrder };
      if (finalTableId && !emitPayload.table) {
        const t = await Table.findByPk(finalTableId);
        if (t) {
          emitPayload.table = { id: t.id, name: t.name, tableType: t.tableType, code: t.code };
        }
      } else if (!finalTableId) {
        emitPayload.table = null;
      }
      emitOrderEvent(req.io, subAdminId.toString(), "order_updated", emitPayload);
      req.io.to(`admin:${subAdminId.toString()}`).to(subAdminId.toString()).emit("catalog_updated");
    }

    const targetPhone = updatedOrder.customerPhone || order.customerPhone;
    if (targetPhone && targetPhone !== "9999999999") {
      const sa = await SubAdmin.findByPk(subAdminId);
      if (sa && sa.whatsAppConnected) {
        const clientUrl = getClientUrl(req);
        const receiptUrl = `${clientUrl}/receipt/${updatedOrder.orderNumber || updatedOrder.id}`;
        whatsappManager.sendOrderInvoice(
          subAdminId.toString(),
          targetPhone,
          updatedOrder,
          sa.name || "Store",
          receiptUrl
        ).catch(err => console.error("Waiter order update WhatsApp error:", err));
      }
    }

    return res.json({ message: "Order updated successfully!", order: updatedOrder });
  } catch (error) {
    return next(error);
  }
});

// GET /api/public/download/waiter-apk - Serve Android APK directly for Waiter App
router.get("/download/waiter-apk", (req, res) => {
  const apkPath = path.resolve(__dirname, "../../uploads/waiter-pos.apk");
  if (fs.existsSync(apkPath)) {
    res.setHeader("Content-Type", "application/vnd.android.package-archive");
    res.setHeader("Content-Disposition", 'attachment; filename="WaiterPOS-App.apk"');
    return res.sendFile(apkPath);
  }
  return res.status(404).json({ message: "Waiter APK file is currently being generated. Please use the QR code." });
});

// GET /api/public/waiter/:subAdminId/orders - Get active orders for Waiter App (supports UUID or shortCode)
router.get("/waiter/:subAdminId/orders", async (req, res, next) => {
  try {
    const rawRef = String(req.params.subAdminId || "").trim();
    if (!isValidRestaurantRef(rawRef)) {
      return res.status(400).json({ message: "Invalid restaurant ID or code" });
    }
    const subAdmin = await resolveSubAdminByIdOrCode(rawRef, ["id", "waiterPin", "waiters", "waiterName", "waiterPassword"]);
    if (!subAdmin) {
      return res.status(404).json({ message: "Restaurant not found" });
    }
    const authCheck = checkWaiterAuth(req, subAdmin);
    if (!authCheck.ok) {
      return res.status(authCheck.status).json({ message: authCheck.message });
    }

    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const orders = await Order.findAll({
      where: {
        subAdminId: subAdmin.id,
        createdAt: { [Op.gte]: oneDayAgo },
        status: { [Op.in]: ["pending", "accepted", "preparing", "ready", "served"] }
      },
      order: [["createdAt", "DESC"]],
      limit: 100
    });

    return res.json(authCheck.authenticated ? orders : orders.map(sanitizePublicOrder));
  } catch (error) {
    return next(error);
  }
});

// GET /api/public/waiter/:subAdminId/users - Search users by phone or name for Waiter App (supports UUID or shortCode)
router.get("/waiter/:subAdminId/users", async (req, res, next) => {
  try {
    const rawRef = String(req.params.subAdminId || "").trim();
    const rawSearch = typeof req.query.search === "string" ? req.query.search.trim() : "";
    if (!isValidRestaurantRef(rawRef)) {
      return res.status(400).json({ message: "Invalid restaurant ID or code" });
    }
    const subAdmin = await resolveSubAdminByIdOrCode(rawRef, ["id", "waiterPin", "waiters", "waiterName", "waiterPassword"]);
    if (!subAdmin) {
      return res.status(404).json({ message: "Restaurant not found" });
    }
    const authCheck = checkWaiterAuth(req, subAdmin);
    if (!authCheck.ok) {
      return res.status(authCheck.status).json({ message: authCheck.message });
    }

    if (rawSearch.length < 3) {
      return res.json([]);
    }
    const safeSearch = escapeLike(rawSearch);

    const users = await User.findAll({
      where: {
        subAdminId: subAdmin.id,
        [Op.or]: [
          { phone: { [Op.iLike]: `%${safeSearch}%` } },
          { name: { [Op.iLike]: `%${safeSearch}%` } }
        ]
      },
      attributes: ["id", "name", "phone"],
      limit: 10
    });

    return res.json(users.map((u) => ({ id: u.id, _id: u.id, name: u.name, phone: u.phone })));
  } catch (error) {
    return next(error);
  }
});

export default router;
