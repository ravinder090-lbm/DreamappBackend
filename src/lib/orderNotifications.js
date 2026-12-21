import { SubAdmin } from "../models/SubAdmin.js";
import { whatsappManager } from "./whatsappManager.js";

export function normalizePhoneKey(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

export function isReadyStatus(status) {
  const s = String(status || "").trim().toLowerCase();
  return s === "ready" || s === "completed";
}

function getClientUrl(req) {
  return (
    req?.headers?.origin ||
    process.env.CLIENT_URL ||
    process.env.FRONTEND_URL ||
    "https://dinestay.shop"
  ).replace(/\/$/, "");
}

/**
 * Notify logged-in customer on both Web (Socket.io customer room) and WhatsApp
 * when an order transitions into "ready" or "completed".
 */
export async function notifyOrderReady({ req, order, previousStatus, subAdmin: providedSubAdmin }) {
  if (!order) return;
  const newStatus = String(order.status || "").trim().toLowerCase();
  const prevStatus = String(previousStatus || "").trim().toLowerCase();

  // Only fire once on transition into ready/completed
  if (!isReadyStatus(newStatus) || isReadyStatus(prevStatus)) {
    return;
  }

  const subAdminId = order.subAdminId?.toString();
  if (!subAdminId) return;

  let subAdmin = providedSubAdmin;
  if (!subAdmin) {
    subAdmin = await SubAdmin.findByPk(subAdminId, {
      attributes: ["id", "name", "whatsAppConnected"]
    }).catch(() => null);
  }
  const storeName = subAdmin?.name || "Store";
  const clientUrl = getClientUrl(req);
  const receiptUrl = `${clientUrl}/receipt/${order.orderNumber || order.id}`;
  const phoneKey = normalizePhoneKey(order.customerPhone);

  // 1. Web notification (privacy-safe per-customer room)
  if (req?.io && phoneKey) {
    const payload = {
      orderId: String(order.id || order._id || ""),
      orderNumber: order.orderNumber || "",
      orderType: order.orderType || "Dine In",
      tableName: order.tableName || order.table?.name || "",
      total: Number(order.total || 0),
      status: newStatus,
      storeName,
      receiptUrl: `/receipt/${order.orderNumber || order.id}`,
      readyAt: new Date().toISOString(),
    };
    req.io.to(`customer:${phoneKey}`).emit("order_ready", payload);
  }

  // 2. WhatsApp notification (non-blocking)
  if (order.customerPhone) {
    whatsappManager
      .sendOrderReady(subAdminId, order.customerPhone, order, storeName, receiptUrl)
      .catch((err) => console.error("Order-ready WhatsApp error:", err.message));
  }
}
