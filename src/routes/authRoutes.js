import jwt from "jsonwebtoken";
import net from "net";
import os from "os";
import crypto from "crypto";
import dns from "dns/promises";
import { Router } from "express";
import { sequelize } from "../lib/db.js";
import { SubAdmin } from "../models/SubAdmin.js";
import { SuperAdmin } from "../models/SuperAdmin.js";
import { SubscriptionPlan } from "../models/SubscriptionPlan.js";
import { DeliveryAgent } from "../models/DeliveryAgent.js";
import { Lead } from "../models/Lead.js";
import { requireAuth } from "../middleware/auth.js";
import { geocodeAddress } from "../lib/googleMaps.js";
import { whatsappManager } from "../lib/whatsappManager.js";
import { invalidateWaiterCache } from "./publicRoutes.js";
import { Op } from "sequelize";
import nodemailer from "nodemailer";
import bcrypt from "bcrypt";
import { getWaiterCredentials, hasWaiterCredentials, publicWaiterCredentials, waiterNameKey } from "../lib/waiterCredentials.js";
import { clampPagination, safeCompare } from "../lib/security.js";
import { ensureSubAdminShortCode } from "../lib/shortCode.js";

const otpCache = new Map();
const otpSendCooldown = new Map();
const resetOtpAttempts = new Map();
const OTP_SEND_COOLDOWN_MS = 30 * 1000;
const OTP_MAX_ATTEMPTS = 5;

function generateOtp() {
  return crypto.randomInt(100000, 1000000).toString();
}

function checkOtpCooldown(key) {
  const lastSent = otpSendCooldown.get(key) || 0;
  const remainingMs = OTP_SEND_COOLDOWN_MS - (Date.now() - lastSent);
  if (remainingMs > 0) {
    return Math.ceil(remainingMs / 1000);
  }
  otpSendCooldown.set(key, Date.now());
  return 0;
}

const cleanupAuthTimer = setInterval(() => {
  const now = Date.now();
  for (const [k, v] of otpCache.entries()) {
    if (!v || v.expires < now) otpCache.delete(k);
  }
  for (const [k, ts] of otpSendCooldown.entries()) {
    if (now - ts > OTP_SEND_COOLDOWN_MS * 2) otpSendCooldown.delete(k);
  }
  for (const [k, entry] of resetOtpAttempts.entries()) {
    if (!entry || entry.expires < now) resetOtpAttempts.delete(k);
  }
}, 5 * 60 * 1000);
if (cleanupAuthTimer.unref) cleanupAuthTimer.unref();

const ALLOWED_PRINTER_PORTS = new Set([515, 631, 9100, 9101, 9102, 9103, 9104, 9105, 9106, 9107, 9108, 9109]);

function isPrivateIp(ip) {
  const normalized = ip.toLowerCase().replace(/^::ffff:/, "");
  if (normalized.startsWith("10.")) return true;
  if (normalized.startsWith("192.168.")) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(normalized)) return true;
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true;
  return false;
}

function isBlockedPrinterIp(ip) {
  if (!ip) return true;
  const normalized = ip.toLowerCase().replace(/^::ffff:/, "");
  if (normalized === "::1" || normalized === "::" || normalized === "0.0.0.0") return true;
  if (normalized.startsWith("127.") || normalized.startsWith("0.")) return true;
  if (normalized.startsWith("169.254.") || normalized.startsWith("fe80:")) return true;
  // Block RFC1918/ULA private IPs in cloud production unless explicitly opted in for on-prem LAN printers
  if (process.env.NODE_ENV === "production" && process.env.ALLOW_LAN_PRINTERS !== "true" && isPrivateIp(normalized)) {
    return true;
  }
  return false;
}

async function validatePrinterTarget(host, rawPort) {
  const port = Number(rawPort) || 9100;
  if (!ALLOWED_PRINTER_PORTS.has(port)) {
    return { ok: false, message: `Port ${port} is not allowed for thermal printers. Use 9100-9109, 515, or 631.` };
  }
  const cleanHost = String(host || "").trim();
  if (!cleanHost || cleanHost.length > 253) {
    return { ok: false, message: "Invalid printer host" };
  }
  if (cleanHost.toLowerCase() === "localhost") {
    return { ok: false, message: "Loopback host is not allowed for network printers." };
  }
  if (net.isIP(cleanHost)) {
    if (isBlockedPrinterIp(cleanHost)) {
      return { ok: false, message: "Loopback or link-local IP addresses are not allowed for network printers." };
    }
    return { ok: true, host: cleanHost, port };
  }
  try {
    const records = await dns.lookup(cleanHost, { all: true });
    if (!records.length || records.some((r) => isBlockedPrinterIp(r.address))) {
      return { ok: false, message: "Printer hostname resolves to a disallowed address." };
    }
    return { ok: true, host: records[0].address, port };
  } catch (err) {
    return { ok: false, message: `Could not resolve printer host: ${cleanHost}` };
  }
}

export const ALL_MENU_THEMES = ["default", "modern", "dark", "list", "elegant", "lapinoz", "food-app", "custom"];

export async function getGlobalEnabledThemes() {
  try {
    const admin = await SuperAdmin.findOne({
      attributes: ["enabledMenuThemes"],
      order: [["createdAt", "ASC"]]
    });
    if (admin && Array.isArray(admin.enabledMenuThemes) && admin.enabledMenuThemes.length > 0) {
      return admin.enabledMenuThemes;
    }
  } catch (err) {
    console.error("Error fetching enabled menu themes:", err);
  }
  return ALL_MENU_THEMES;
}

function configPayload(subAdmin) {
  const waiters = publicWaiterCredentials(subAdmin);
  return {
    shortCode: subAdmin.shortCode || "",
    address: subAdmin.address || "",
    deliveryRadius: subAdmin.deliveryRadius || 0,
    lat: subAdmin.lat || 0,
    lng: subAdmin.lng || 0,
    themeColor: subAdmin.themeColor || "#1d6f56",
    logo: subAdmin.logo || "",
    enableDineIn: subAdmin.enableDineIn !== false,
    enableTakeAway: subAdmin.enableTakeAway !== false,
    enableDelivery: subAdmin.enableDelivery !== false,
    enableCOD: subAdmin.enableCOD !== false,
    autoAcceptOrders: subAdmin.autoAcceptOrders !== false,
    publicMenuTheme: subAdmin.publicMenuTheme || "default",
    waiterPin: subAdmin.waiterPin || "",
    // waiterName is retained for an older settings client during rollout.
    waiterName: waiters[0]?.name || "",
    waiters,
    hasWaiterCredentials: hasWaiterCredentials(subAdmin),
    waiterTone: subAdmin.waiterTone || "default",
    orderTone: subAdmin.orderTone || "default",
    sgstPercent: subAdmin.sgstPercent || 0,
    cgstPercent: subAdmin.cgstPercent || 0,
    deliveryCharges: subAdmin.deliveryCharges || 0,
  };
}

const router = Router();

function createToken(user, role) {
  return jwt.sign(
    {
      id: user.id || user._id,
      name: user.name,
      email: user.email,
      role,
    },
    process.env.JWT_SECRET,
    { expiresIn: "1d" }
  );
}

router.post("/login", async (req, res, next) => {
  try {
    const { email, password, role } = req.body;

    if (!email || !password || !role) {
      return res.status(400).json({ message: "Email, password, and role are required" });
    }
    if (role !== "superadmin" && role !== "subadmin") {
      return res.status(400).json({ message: "Invalid login role" });
    }
    if (typeof email !== "string" || typeof password !== "string") {
      return res.status(400).json({ message: "Invalid credentials format" });
    }

    const Model = role === "superadmin" ? SuperAdmin : SubAdmin;
    const user = await Model.findOne({ where: { email } });

    if (!user || !(await user.comparePassword(password))) {
      return res.status(401).json({ message: "Invalid email or password" });
    }

    if (role === "subadmin" && user.status !== "active") {
      return res.status(403).json({ message: "This subadmin account is inactive" });
    }

    const token = createToken(user, role);

    return res.json({
      token,
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        logo: user.logo || "",
        role,
        ...(role === "subadmin" && { subscriptionPlan: await user.getSubscriptionPlan() })
      },
    });
  } catch (error) {
    return next(error);
  }
});

router.post("/signup/send-otp", async (req, res, next) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ message: "Email is required" });

    const existing = await SubAdmin.findOne({ where: { email } });
    if (existing) return res.status(400).json({ message: "Email already in use" });

    try {
      const existingLead = await Lead.findOne({ where: { email } });
      if (!existingLead) {
        await Lead.create({ email, source: 'signup_attempt' });
      }
    } catch (e) {
      console.error("Failed to save lead:", e);
    }

    const emailKey = String(email).trim().toLowerCase();
    const waitSec = checkOtpCooldown(`signup:${emailKey}`);
    if (waitSec > 0) {
      return res.status(429).json({ message: `Please wait ${waitSec}s before requesting another OTP.` });
    }

    const admin = await SuperAdmin.findOne();
    const otp = generateOtp();
    otpCache.set(emailKey, { otp, expires: Date.now() + 10 * 60 * 1000, attempts: 0 });

    if (!admin || !admin.smtpEmail || !admin.smtpPassword) {
      if (process.env.NODE_ENV !== "production" && (req.hostname === "localhost" || req.hostname === "127.0.0.1")) {
        console.log(`[DEV MODE] OTP for ${email}: ${otp}`);
        return res.json({ message: "OTP generated (check server console, SMTP not configured)" });
      }
      return res.status(500).json({ message: "SMTP is not configured in this environment's Super Admin dashboard. Please configure it first." });
    }

    const transporter = nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 587,
      secure: false, // true for 465, false for other ports (automatically uses STARTTLS)
      auth: {
        user: admin.smtpEmail,
        pass: admin.smtpPassword
      }
    });

    try {
      await transporter.sendMail({
        from: admin.smtpEmail,
        to: email,
        subject: "DineStay POS - Signup OTP",
        text: `Your OTP for signup is: ${otp}. It will expire in 10 minutes.`
      });
      res.json({ message: "OTP sent successfully" });
    } catch (mailError) {
      console.error("SMTP Error:", mailError);
      if (req.hostname === 'localhost' || req.hostname === '127.0.0.1') {
        console.log(`[DEV MODE] OTP for ${email}: ${otp}`);
        return res.json({ message: "OTP generated (fallback: check server console due to SMTP error)" });
      }
      return res.status(500).json({ message: "Failed to send email from server. Check your Gmail App Password and SMTP settings." });
    }
  } catch (error) {
    next(error);
  }
});

router.post("/signup", async (req, res, next) => {
  try {
    const { name, email, password, phone, otp } = req.body;
    if (!name || !email || !password || !otp) {
      return res.status(400).json({ message: "Name, email, password, and OTP are required" });
    }
    if (typeof password !== "string" || password.length < 6) {
      return res.status(400).json({ message: "Password must be at least 6 characters long" });
    }

    const emailKey = String(email).trim().toLowerCase();
    const cached = otpCache.get(emailKey);
    if (!cached || cached.expires < Date.now()) {
      otpCache.delete(emailKey);
      return res.status(400).json({ message: "Invalid or expired OTP" });
    }
    if (cached.otp !== String(otp).trim()) {
      cached.attempts = (cached.attempts || 0) + 1;
      if (cached.attempts >= OTP_MAX_ATTEMPTS) {
        otpCache.delete(emailKey);
        return res.status(429).json({ message: "Too many invalid attempts. Please request a new OTP." });
      }
      return res.status(400).json({ message: "Invalid or expired OTP" });
    }

    const existing = await SubAdmin.findOne({ where: { email } });
    if (existing) {
      return res.status(400).json({ message: "Email already in use" });
    }

    let freePlan = await SubscriptionPlan.findOne({ where: { price: 0 } });
    if (!freePlan) {
      freePlan = await SubscriptionPlan.create({ name: "Free Trial", price: 0, tableLimit: 5, menuLimit: 20 });
    }

    const subAdmin = await SubAdmin.create({
      name,
      email,
      password,
      phone: phone || "",
      status: "active",
      subscriptionPlanId: freePlan.id
    });

    otpCache.delete(emailKey);

    const token = createToken(subAdmin, "subadmin");

    return res.status(201).json({
      token,
      user: {
        id: subAdmin.id || subAdmin._id,
        name: subAdmin.name,
        email: subAdmin.email,
        logo: subAdmin.logo || "",
        role: "subadmin"
      }
    });
  } catch (error) {
    return next(error);
  }
});

router.post("/demo/send-otp", async (req, res, next) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ message: "Email is required" });

    try {
      const existingLead = await Lead.findOne({ where: { email } });
      if (!existingLead) {
        await Lead.create({ email, source: 'demo_access' });
      }
    } catch (e) {
      console.error("Failed to save lead:", e);
    }

    const emailKey = String(email).trim().toLowerCase();
    const waitSec = checkOtpCooldown(`demo:${emailKey}`);
    if (waitSec > 0) {
      return res.status(429).json({ message: `Please wait ${waitSec}s before requesting another OTP.` });
    }

    const admin = await SuperAdmin.findOne();
    const otp = generateOtp();
    otpCache.set(emailKey + "_demo", { otp, expires: Date.now() + 10 * 60 * 1000, attempts: 0 });

    if (!admin || !admin.smtpEmail || !admin.smtpPassword) {
      if (process.env.NODE_ENV !== "production" && (req.hostname === "localhost" || req.hostname === "127.0.0.1")) {
        console.log(`[DEV MODE] Demo OTP for ${email}: ${otp}`);
        return res.json({ message: "OTP generated (check server console, SMTP not configured)" });
      }
      return res.status(500).json({ message: "SMTP is not configured in this environment's Super Admin dashboard. Please configure it first." });
    }

    const transporter = nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 587,
      secure: false, // true for 465, false for other ports (automatically uses STARTTLS)
      auth: {
        user: admin.smtpEmail,
        pass: admin.smtpPassword
      }
    });

    try {
      await transporter.sendMail({
        from: admin.smtpEmail,
        to: email,
        subject: "DineStay POS - Demo Access OTP",
        text: `Your OTP to access the demo is: ${otp}. It will expire in 10 minutes.`
      });
      res.json({ message: "OTP sent successfully" });
    } catch (mailError) {
      console.error("SMTP Error:", mailError);
      if (req.hostname === 'localhost' || req.hostname === '127.0.0.1') {
        console.log(`[DEV MODE] Demo OTP for ${email}: ${otp}`);
        return res.json({ message: "OTP generated (fallback: check server console due to SMTP error)" });
      }
      return res.status(500).json({ message: "Failed to send email from server. Check your Gmail App Password and SMTP settings." });
    }
  } catch (error) {
    next(error);
  }
});

router.post("/demo-login-otp", async (req, res, next) => {
  try {
    const { email, otp } = req.body;
    if (!email || !otp) {
      return res.status(400).json({ message: "Email and OTP are required" });
    }

    const emailKey = String(email).trim().toLowerCase();
    const cached = otpCache.get(emailKey + "_demo");
    if (!cached || cached.expires < Date.now()) {
      otpCache.delete(emailKey + "_demo");
      return res.status(400).json({ message: "Invalid or expired OTP" });
    }
    if (cached.otp !== String(otp).trim()) {
      cached.attempts = (cached.attempts || 0) + 1;
      if (cached.attempts >= OTP_MAX_ATTEMPTS) {
        otpCache.delete(emailKey + "_demo");
        return res.status(429).json({ message: "Too many invalid attempts. Please request a new OTP." });
      }
      return res.status(400).json({ message: "Invalid or expired OTP" });
    }

    const user = await SubAdmin.findOne({
      where: {
        email: { [Op.in]: ['demo@DineStay.com', 'demo@dreamapp.com'] }
      }
    });
    if (!user) {
      return res.status(404).json({ message: "Demo account not found. Please contact support." });
    }

    otpCache.delete(emailKey + "_demo");

    const token = createToken(user, "subadmin");

    return res.json({
      token,
      user: {
        id: user._id || user.id,
        name: user.name,
        email: user.email,
        logo: user.logo || "",
        role: "subadmin",
        subscriptionPlan: await user.getSubscriptionPlan()
      }
    });
  } catch (error) {
    return next(error);
  }
});

router.post("/delivery-login", async (req, res, next) => {
  try {
    const { phone, pin } = req.body;
    if (!phone || !pin || typeof phone !== "string" || typeof pin !== "string") {
      return res.status(400).json({ message: "Phone and PIN are required" });
    }

    const agent = await DeliveryAgent.findOne({ where: { phone: phone.trim(), pin: pin.trim() } });
    if (!agent) {
      return res.status(401).json({ message: "Invalid phone or PIN" });
    }

    const token = createToken(agent, "delivery_agent");

    return res.json({
      token,
      user: {
        id: agent.id,
        name: agent.name,
        phone: agent.phone,
        role: "delivery_agent",
        subAdminId: agent.subAdminId
      }
    });
  } catch (error) {
    return next(error);
  }
});

router.get("/me", requireAuth(["superadmin", "subadmin"]), async (req, res, next) => {
  try {
    if (req.user.role === "subadmin") {
      const subAdmin = await SubAdmin.findByPk(req.user.id, { include: ["subscriptionPlan"] });
      if (subAdmin) {
        return res.json({ user: { ...req.user, subscriptionPlan: subAdmin.subscriptionPlan } });
      }
    }
    res.json({ user: req.user });
  } catch (error) {
    next(error);
  }
});

router.put("/profile", requireAuth(["subadmin"]), async (req, res, next) => {
  try {
    const { name, logo } = req.body;
    await SubAdmin.update({ name, logo }, { where: { id: req.user.id } });
    const subAdmin = await SubAdmin.findByPk(req.user.id, { include: ["subscriptionPlan"] });
    
    if (!subAdmin) {
      return res.status(404).json({ message: "User not found" });
    }

    res.json({
      id: subAdmin._id,
      name: subAdmin.name,
      email: subAdmin.email,
      logo: subAdmin.logo || "",
      role: "subadmin",
      subscriptionPlan: subAdmin.subscriptionPlan
    });
  } catch (error) {
    next(error);
  }
});

router.put("/change-password", requireAuth(["subadmin"]), async (req, res, next) => {
  try {
    const { currentPassword, newPassword } = req.body;
    
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ message: "Current and new password are required" });
    }

    if (newPassword.length < 6) {
      return res.status(400).json({ message: "New password must be at least 6 characters long" });
    }

    const subAdmin = await SubAdmin.findByPk(req.user.id);
    if (!subAdmin) {
      return res.status(404).json({ message: "User not found" });
    }

    const isMatch = await subAdmin.comparePassword(currentPassword);
    if (!isMatch) {
      return res.status(400).json({ message: "Incorrect current password" });
    }

    if (currentPassword === newPassword) {
      return res.status(400).json({ message: "New password cannot be the same as your current password" });
    }

    subAdmin.password = newPassword;
    await subAdmin.save();

    res.json({ message: "Password updated successfully" });
  } catch (error) {
    next(error);
  }
});

router.get("/config", requireAuth(["subadmin"]), async (req, res, next) => {
  try {
    const subAdmin = await SubAdmin.findByPk(req.user.id);
    if (!subAdmin) {
      return res.status(404).json({ message: "Subadmin not found" });
    }
    await ensureSubAdminShortCode(subAdmin, SubAdmin);
    const enabledMenuThemes = await getGlobalEnabledThemes();
    const payload = configPayload(subAdmin);
    payload.enabledMenuThemes = enabledMenuThemes;
    if (!enabledMenuThemes.includes(payload.publicMenuTheme)) {
      payload.publicMenuTheme = enabledMenuThemes[0] || "food-app";
    }
    return res.json(payload);
  } catch (error) {
    return next(error);
  }
});

router.put("/config", requireAuth(["subadmin"]), async (req, res, next) => {
  try {
    const { address, deliveryRadius, lat, lng, themeColor, publicMenuTheme, waiterPin, waiterName, waiterPassword, waiterAction, waiterTone, orderTone, logo, enableDineIn, enableTakeAway, enableDelivery, enableCOD, autoAcceptOrders, sgstPercent, cgstPercent, deliveryCharges } = req.body;

    const updateData = {};
    if (address !== undefined) updateData.address = address;
    if (deliveryRadius !== undefined) updateData.deliveryRadius = Number(deliveryRadius) || 0;
    if (lat !== undefined) updateData.lat = Number(lat) || 0;
    if (lng !== undefined) updateData.lng = Number(lng) || 0;
    if (themeColor !== undefined) updateData.themeColor = themeColor;
    if (publicMenuTheme !== undefined) {
      const enabledMenuThemes = await getGlobalEnabledThemes();
      if (!enabledMenuThemes.includes(publicMenuTheme)) {
        return res.status(400).json({
          message: `The "${publicMenuTheme}" menu layout has been disabled by Super Admin.`
        });
      }
      updateData.publicMenuTheme = publicMenuTheme;
    }
    if (waiterPin !== undefined) updateData.waiterPin = waiterPin;
    if (!waiterAction) {
      if (waiterName !== undefined) updateData.waiterName = String(waiterName).trim();
      if (waiterPassword !== undefined && waiterPassword !== "") {
        if (String(waiterPassword).length < 4) {
          return res.status(400).json({ message: "Waiter password must be at least 4 characters" });
        }
        updateData.waiterPassword = String(waiterPassword);
      }
    }
    if (waiterTone !== undefined) updateData.waiterTone = waiterTone;
    if (orderTone !== undefined) updateData.orderTone = orderTone;
    if (logo !== undefined) updateData.logo = logo;
    if (enableDineIn !== undefined) updateData.enableDineIn = !!enableDineIn;
    if (enableTakeAway !== undefined) updateData.enableTakeAway = !!enableTakeAway;
    if (enableDelivery !== undefined) updateData.enableDelivery = !!enableDelivery;
    if (enableCOD !== undefined) updateData.enableCOD = !!enableCOD;
    if (autoAcceptOrders !== undefined) updateData.autoAcceptOrders = !!autoAcceptOrders;
    if (sgstPercent !== undefined) updateData.sgstPercent = Number(sgstPercent) || 0;
    if (cgstPercent !== undefined) updateData.cgstPercent = Number(cgstPercent) || 0;
    if (deliveryCharges !== undefined) updateData.deliveryCharges = Number(deliveryCharges) || 0;

    if (updateData.address && (!updateData.lat || !updateData.lng)) {
      const coords = await geocodeAddress(updateData.address);
      if (coords) {
        updateData.lat = coords.lat;
        updateData.lng = coords.lng;
      }
    }

    const subAdmin = await SubAdmin.findByPk(req.user.id);
    if (!subAdmin) {
      return res.status(404).json({ message: "Subadmin not found" });
    }

    if (waiterAction) {
      const name = String(waiterName || "").trim();
      const nameKey = waiterNameKey(name);
      const waiters = getWaiterCredentials(subAdmin);

      if (waiterAction === "add") {
        if (!name) {
          return res.status(400).json({ message: "Waiter name is required" });
        }
        if (String(waiterPassword || "").length < 4) {
          return res.status(400).json({ message: "Waiter password must be at least 4 characters" });
        }
        if (waiters.some((waiter) => waiterNameKey(waiter.name) === nameKey)) {
          return res.status(400).json({ message: "A waiter with this name already exists" });
        }
        waiters.push({ name, password: await bcrypt.hash(String(waiterPassword), 10) });
      } else if (waiterAction === "remove") {
        const remainingWaiters = waiters.filter((waiter) => waiterNameKey(waiter.name) !== nameKey);
        if (!name || remainingWaiters.length === waiters.length) {
          return res.status(404).json({ message: "Waiter not found" });
        }
        waiters.splice(0, waiters.length, ...remainingWaiters);
      } else {
        return res.status(400).json({ message: "Unsupported waiter action" });
      }

      updateData.waiters = waiters;
      // Once managed as a list, move any legacy credential into the list and
      // clear it so deleting the final waiter truly removes access.
      updateData.waiterName = "";
      updateData.waiterPassword = "";
    } else {
      const effectiveWaiterName = updateData.waiterName !== undefined ? updateData.waiterName : subAdmin.waiterName;
      const hasNewWaiterPassword = updateData.waiterPassword !== undefined;
      if (waiterName !== undefined && !effectiveWaiterName) {
        updateData.waiterPassword = "";
      } else if (effectiveWaiterName && !subAdmin.waiterPassword && !hasNewWaiterPassword) {
        return res.status(400).json({ message: "Set a password when creating a waiter login" });
      } else if (hasNewWaiterPassword && !effectiveWaiterName) {
        return res.status(400).json({ message: "Enter a waiter name before setting a password" });
      }
    }

    Object.assign(subAdmin, updateData);
    await subAdmin.save();
    if (waiterAction || waiterName !== undefined || waiterPassword !== undefined || waiterPin !== undefined) {
      invalidateWaiterCache(subAdmin.id);
    }
    if (req.io && (orderTone !== undefined || waiterTone !== undefined)) {
      req.io.to(`admin:${subAdmin.id.toString()}`).to(subAdmin.id.toString()).emit("tones_updated", {
        orderTone: subAdmin.orderTone || "default",
        waiterTone: subAdmin.waiterTone || "default"
      });
    }
    return res.json({
      message: "Configuration updated successfully",
      config: configPayload(subAdmin)
    });
  } catch (error) {
    return next(error);
  }
});

router.post("/forgot-password", async (req, res, next) => {
  try {
    const { phone } = req.body;
    if (!phone || typeof phone !== "string") {
      return res.status(400).json({ message: "WhatsApp number is required." });
    }

    let cleaned = phone.replace(/\D/g, "");
    if (cleaned.length < 10) {
      return res.status(400).json({ message: "Please provide a valid 10+ digit WhatsApp number." });
    }
    if (cleaned.length === 10) {
      cleaned = "91" + cleaned;
    }

    const subAdmin = await SubAdmin.findOne({
      where: {
        [Op.or]: [
          { whatsAppNumber: cleaned },
          { phone: cleaned }
        ]
      }
    });

    if (!subAdmin) {
      return res.status(404).json({ message: "No user found with this number." });
    }

    if (!subAdmin.whatsAppConnected) {
      return res.status(400).json({ message: "Your WhatsApp is not connected. Please contact the administrator to change your password." });
    }

    const waitSec = checkOtpCooldown(`reset:${cleaned}`);
    if (waitSec > 0) {
      return res.status(429).json({ message: `Please wait ${waitSec}s before requesting another OTP.` });
    }

    const otp = generateOtp();
    subAdmin.resetPasswordOtp = otp;
    subAdmin.resetPasswordOtpExpires = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes
    await subAdmin.save();
    resetOtpAttempts.delete(subAdmin.id.toString());

    await whatsappManager.sendOTP(subAdmin.id, subAdmin.whatsAppNumber || cleaned, otp);

    return res.json({ message: "OTP sent to your WhatsApp number." });
  } catch (error) {
    return next(error);
  }
});

router.post("/verify-otp", async (req, res, next) => {
  try {
    const { phone, otp } = req.body;
    if (!phone || !otp || typeof phone !== "string") {
      return res.status(400).json({ message: "WhatsApp number and OTP are required." });
    }

    let cleaned = phone.replace(/\D/g, "");
    if (cleaned.length < 10) {
      return res.status(400).json({ message: "Invalid or expired OTP." });
    }
    if (cleaned.length === 10) {
      cleaned = "91" + cleaned;
    }

    const subAdmin = await SubAdmin.findOne({
      where: {
        [Op.or]: [
          { whatsAppNumber: cleaned },
          { phone: cleaned }
        ]
      }
    });

    if (!subAdmin || !subAdmin.resetPasswordOtp || !subAdmin.resetPasswordOtpExpires || subAdmin.resetPasswordOtpExpires <= new Date()) {
      return res.status(400).json({ message: "Invalid or expired OTP." });
    }

    if (!safeCompare(subAdmin.resetPasswordOtp, String(otp).trim())) {
      const attemptKey = subAdmin.id.toString();
      const prev = resetOtpAttempts.get(attemptKey);
      const attempts = (prev && prev.expires > Date.now() ? prev.count : 0) + 1;
      if (attempts >= OTP_MAX_ATTEMPTS) {
        subAdmin.resetPasswordOtp = null;
        subAdmin.resetPasswordOtpExpires = null;
        await subAdmin.save();
        resetOtpAttempts.delete(attemptKey);
        return res.status(429).json({ message: "Too many invalid attempts. Please request a new OTP." });
      }
      resetOtpAttempts.set(attemptKey, { count: attempts, expires: Date.now() + 15 * 60 * 1000 });
      return res.status(400).json({ message: "Invalid or expired OTP." });
    }

    return res.json({ message: "OTP verified successfully." });
  } catch (error) {
    return next(error);
  }
});

router.post("/reset-password", async (req, res, next) => {
  try {
    const { phone, otp, newPassword } = req.body;
    if (!phone || !otp || !newPassword || typeof phone !== "string" || typeof newPassword !== "string") {
      return res.status(400).json({ message: "All fields are required." });
    }

    if (newPassword.length < 6) {
      return res.status(400).json({ message: "New password must be at least 6 characters long." });
    }

    let cleaned = phone.replace(/\D/g, "");
    if (cleaned.length < 10) {
      return res.status(400).json({ message: "Invalid or expired OTP." });
    }
    if (cleaned.length === 10) {
      cleaned = "91" + cleaned;
    }

    const subAdmin = await SubAdmin.findOne({
      where: {
        [Op.or]: [
          { whatsAppNumber: cleaned },
          { phone: cleaned }
        ]
      }
    });

    if (!subAdmin || !subAdmin.resetPasswordOtp || !subAdmin.resetPasswordOtpExpires || subAdmin.resetPasswordOtpExpires <= new Date()) {
      return res.status(400).json({ message: "Invalid or expired OTP." });
    }

    if (!safeCompare(subAdmin.resetPasswordOtp, String(otp).trim())) {
      const attemptKey = subAdmin.id.toString();
      const prev = resetOtpAttempts.get(attemptKey);
      const attempts = (prev && prev.expires > Date.now() ? prev.count : 0) + 1;
      if (attempts >= OTP_MAX_ATTEMPTS) {
        subAdmin.resetPasswordOtp = null;
        subAdmin.resetPasswordOtpExpires = null;
        await subAdmin.save();
        resetOtpAttempts.delete(attemptKey);
        return res.status(429).json({ message: "Too many invalid attempts. Please request a new OTP." });
      }
      resetOtpAttempts.set(attemptKey, { count: attempts, expires: Date.now() + 15 * 60 * 1000 });
      return res.status(400).json({ message: "Invalid or expired OTP." });
    }

    subAdmin.password = newPassword;
    subAdmin.resetPasswordOtp = null;
    subAdmin.resetPasswordOtpExpires = null;
    await subAdmin.save();
    resetOtpAttempts.delete(subAdmin.id.toString());

    return res.json({ message: "Password reset successfully." });
  } catch (error) {
    return next(error);
  }
});

router.get("/superadmin/config", requireAuth(["superadmin"]), async (req, res, next) => {
  try {
    const admin = await SuperAdmin.findByPk(req.user.id);
    if (!admin) return res.status(404).json({ message: "Admin not found" });
    const enabledMenuThemes = Array.isArray(admin.enabledMenuThemes) && admin.enabledMenuThemes.length > 0
      ? admin.enabledMenuThemes
      : ALL_MENU_THEMES;
    res.json({
      smtpEmail: admin.smtpEmail || "",
      smtpPassword: "",
      smtpPasswordSet: Boolean(admin.smtpPassword),
      enabledMenuThemes
    });
  } catch (error) {
    next(error);
  }
});

router.put("/superadmin/config", requireAuth(["superadmin"]), async (req, res, next) => {
  try {
    const { smtpEmail, smtpPassword, enabledMenuThemes } = req.body;
    const updateData = {};
    if (smtpEmail !== undefined) updateData.smtpEmail = String(smtpEmail || "").trim();
    if (typeof smtpPassword === "string" && smtpPassword.trim().length > 0) {
      updateData.smtpPassword = smtpPassword.trim();
    }
    if (enabledMenuThemes !== undefined && Array.isArray(enabledMenuThemes)) {
      updateData.enabledMenuThemes = enabledMenuThemes.filter((t) => ALL_MENU_THEMES.includes(t));
    }
    await SuperAdmin.update(
      updateData,
      { where: { id: req.user.id } }
    );
    res.json({ message: "Configuration updated successfully" });
  } catch (error) {
    next(error);
  }
});

router.get("/superadmin/leads", requireAuth(["superadmin"]), async (req, res, next) => {
  try {
    const { limit, offset } = clampPagination(req.query, 50, 200);
    const leads = await Lead.findAll({
      order: [["createdAt", "DESC"]],
      limit,
      offset,
    });
    res.json(leads);
  } catch (error) {
    next(error);
  }
});

function formatBytes(bytes, decimals = 2) {
  if (!+bytes) return '0 Bytes';
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(dm))} ${sizes[i]}`;
}

router.get("/superadmin/system-status", requireAuth(["superadmin"]), async (req, res, next) => {
  try {
    const startTime = Date.now();

    // 1. Current DB Size
    const [dbSizeRows] = await sequelize.query(`
      SELECT 
        current_database() AS db_name,
        pg_database_size(current_database()) AS size_bytes,
        pg_size_pretty(pg_database_size(current_database())) AS size_pretty;
    `);
    const dbSize = dbSizeRows && dbSizeRows[0] ? dbSizeRows[0] : {};
    const usedBytes = parseInt(dbSize.size_bytes, 10) || 0;

    // Allocated database storage limit (default 512 MB for free cloud DB or configurable via DB_STORAGE_QUOTA_MB)
    const parsedQuota = parseInt(process.env.DB_STORAGE_QUOTA_MB, 10);
    const storageQuotaMB = Number.isFinite(parsedQuota) && parsedQuota > 0 ? parsedQuota : 512;
    const allocatedLimitBytes = storageQuotaMB * 1024 * 1024;
    const freeSpaceBytes = Math.max(0, allocatedLimitBytes - usedBytes);
    const dbUsedPercentage = Number(((usedBytes / allocatedLimitBytes) * 100).toFixed(1));

    // 2. Active connections (graceful fallback on restricted/pooled DB roles)
    let activeConnections = 1;
    try {
      const [connRows] = await sequelize.query(`
        SELECT count(*) AS active_connections FROM pg_stat_activity WHERE datname = current_database();
      `);
      activeConnections = parseInt(connRows?.[0]?.active_connections, 10) || 1;
    } catch (_) {}

    // 3. PostgreSQL version
    const [versionRows] = await sequelize.query(`SELECT version();`);
    const pgVersionRaw = versionRows?.[0]?.version || "PostgreSQL";
    const pgVersion = pgVersionRaw.split(",")[0] || "PostgreSQL";

    // 4. Top tables by storage size
    const [tableSizes] = await sequelize.query(`
      SELECT 
        table_name,
        pg_total_relation_size(quote_ident(table_name)) AS bytes,
        pg_size_pretty(pg_total_relation_size(quote_ident(table_name))) AS size_pretty
      FROM information_schema.tables 
      WHERE table_schema = 'public' 
        AND table_type = 'BASE TABLE'
      ORDER BY pg_total_relation_size(quote_ident(table_name)) DESC
      LIMIT 10;
    `);

    // 5. System RAM / Memory
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;
    const memUsage = process.memoryUsage();
    const pingMs = Date.now() - startTime;

    return res.json({
      database: {
        name: dbSize.db_name || "dreamapp",
        sizeBytes: usedBytes,
        sizePretty: dbSize.size_pretty || formatBytes(usedBytes),
        allocatedLimitBytes,
        allocatedLimitPretty: formatBytes(allocatedLimitBytes),
        freeSpaceBytes,
        freeSpacePretty: formatBytes(freeSpaceBytes),
        usedPercentage: dbUsedPercentage,
        activeConnections,
        version: pgVersion,
        pingMs,
        status: usedBytes < allocatedLimitBytes * 0.9 ? "healthy" : "warning",
        topTables: (tableSizes || []).map(t => ({
          tableName: t.table_name,
          bytes: parseInt(t.bytes, 10) || 0,
          sizePretty: t.size_pretty
        }))
      },
      memory: {
        totalBytes: totalMem,
        totalPretty: formatBytes(totalMem),
        usedBytes: usedMem,
        usedPretty: formatBytes(usedMem),
        freeBytes: freeMem,
        freePretty: formatBytes(freeMem),
        usedPercent: Number(((usedMem / totalMem) * 100).toFixed(1)),
        process: {
          rssMB: (memUsage.rss / (1024 * 1024)).toFixed(1),
          heapTotalMB: (memUsage.heapTotal / (1024 * 1024)).toFixed(1),
          heapUsedMB: (memUsage.heapUsed / (1024 * 1024)).toFixed(1)
        },
        uptimeSeconds: Math.floor(process.uptime()),
        nodeVersion: process.version,
        platform: `${os.platform()} (${os.arch()})`
      }
    });
  } catch (error) {
    console.error("System status error:", error);
    next(error);
  }
});

router.post("/test-printer-network", requireAuth(["subadmin", "superadmin"]), async (req, res) => {
  const { host, port = 9100 } = req.body;
  if (!host) {
    return res.status(400).json({ message: "Printer IP address or hostname is required" });
  }

  const target = await validatePrinterTarget(host, port);
  if (!target.ok) {
    return res.status(400).json({ message: target.message });
  }

  const socket = new net.Socket();
  let responded = false;
  const finish = (status, body) => {
    if (responded) return;
    responded = true;
    socket.destroy();
    return res.status(status).json(body);
  };

  socket.setTimeout(6000);
  socket.connect(target.port, target.host, () => {
    finish(200, { success: true, message: `Connected to thermal printer at ${host}:${target.port}` });
  });
  socket.on("error", (err) => {
    finish(500, { message: `Could not connect to printer at ${host}:${target.port}: ${err.message}` });
  });
  socket.on("timeout", () => {
    finish(504, { message: `Connection timed out connecting to printer at ${host}:${target.port}` });
  });
});

router.post("/print-network", requireAuth(["subadmin", "superadmin"]), async (req, res) => {
  const { host, port = 9100, payloadBase64 } = req.body;
  if (!host || !payloadBase64) {
    return res.status(400).json({ message: "Host and print payload are required" });
  }

  const target = await validatePrinterTarget(host, port);
  if (!target.ok) {
    return res.status(400).json({ message: target.message });
  }

  const buffer = Buffer.from(String(payloadBase64), "base64");
  if (buffer.length > 256 * 1024) {
    return res.status(413).json({ message: "Print payload exceeds 256 KB limit" });
  }

  const socket = new net.Socket();
  let responded = false;
  const finish = (status, body) => {
    if (responded) return;
    responded = true;
    socket.destroy();
    return res.status(status).json(body);
  };

  socket.setTimeout(5000);
  socket.connect(target.port, target.host, () => {
    socket.write(buffer, () => {
      socket.end();
      if (!responded) {
        responded = true;
        return res.json({ success: true, message: "Print job sent to network printer" });
      }
    });
  });
  socket.on("error", (err) => {
    finish(500, { message: `Network printer error: ${err.message}` });
  });
  socket.on("timeout", () => {
    finish(504, { message: "Network printer connection timed out" });
  });
});

export default router;
