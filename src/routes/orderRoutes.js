import { Router } from "express";
import { Op } from "sequelize";
import { requireAuth } from "../middleware/auth.js";
import { Order } from "../models/Order.js";
import { Table } from "../models/Table.js";
import { DeliveryAgent } from "../models/DeliveryAgent.js";
import { SubAdmin } from "../models/SubAdmin.js";
import { whatsappManager } from "../lib/whatsappManager.js";
import { notifyOrderReady } from "../lib/orderNotifications.js";
import { getClientUrl } from "./publicRoutes.js";
import { sanitizePublicOrder, createBoundedCache } from "../lib/security.js";

const router = Router();

const ordersCache = createBoundedCache(500);

export function invalidateOrdersCache(subAdminId) {
  if (subAdminId) {
    const sid = subAdminId.toString();
    const prefix = `${sid}_`;
    for (const key of ordersCache.keys()) {
      if (key === sid || key.startsWith(prefix)) {
        ordersCache.delete(key);
      }
    }
  }
}

export function sanitizeOrderItems(items) {
  if (!Array.isArray(items)) return items;
  return items.map(item => {
    if (item && item.image && typeof item.image === "string" && item.image.startsWith("data:image")) {
      return { ...item, image: "" };
    }
    return item;
  });
}

const ALLOWED_ORDER_STATUSES = [
  "pending",
  "accepted",
  "preparing",
  "ready",
  "served",
  "out_for_delivery",
  "delivered",
  "completed",
  "cancelled"
];

const ALLOWED_ORDER_UPDATE_FIELDS = [
  "orderNumber",
  "customerName",
  "customerPhone",
  "status",
  "orderType",
  "deliveryAddress",
  "tableId",
  "tableName",
  "items",
  "subtotal",
  "sgstAmount",
  "cgstAmount",
  "deliveryCharges",
  "total",
  "paymentMethod",
  "paymentStatus",
  "deliveryAgentId"
];

// Helper to auto-release table if no active orders remain
export async function releaseTableIfIdle(tableId, subAdminId, currentOrderId) {
  if (!tableId) return false;
  try {
    const remainingCount = await Order.count({
      where: {
        tableId,
        subAdminId,
        status: { [Op.in]: ["pending", "preparing"] },
        ...(currentOrderId ? { id: { [Op.ne]: currentOrderId } } : {})
      }
    });

    if (remainingCount === 0) {
      await Table.update(
        { status: "available" },
        { where: { id: tableId, subAdminId } }
      );
      return true;
    }
    return false;
  } catch (err) {
    console.error("Failed to auto-release table:", err);
    return false;
  }
}

router.use(requireAuth(["subadmin"]));

router.get("/", async (req, res, next) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const rawLimit = parseInt(req.query.limit, 10);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 100) : 15;
    const search = req.query.search || "";
    const cacheKey = `${req.user.id}_${limit}`;

    // Fast Cache Hit for default listing (Page 1 with no search filter)
    if (page === 1 && !search) {
      const cached = ordersCache.get(cacheKey);
      if (cached && (Date.now() - cached.timestamp < 15000)) {
        res.setHeader("X-Cache", "HIT");
        return res.json(cached.data);
      }
    }

    const options = {
      where: { subAdminId: req.user.id },
      include: [
        { model: Table, as: "table", attributes: ["name", "code", "tableType"] },
        { model: DeliveryAgent, as: "deliveryAgent", attributes: ["id", "name", "phone", "status", "vehicleDetails"] }
      ],
      order: [["createdAt", "DESC"]],
      subQuery: false
    };

    if (search) {
      options.where[Op.or] = [
        { orderNumber: { [Op.iLike]: `%${search}%` } },
        { customerName: { [Op.iLike]: `%${search}%` } },
        { customerPhone: { [Op.iLike]: `%${search}%` } }
      ];
    }

    if (limit > 0) {
      options.limit = limit;
      options.offset = (page - 1) * limit;
    }

    const orders = await Order.findAll(options);

    // Save to cache for default listing
    if (page === 1 && !search) {
      ordersCache.set(cacheKey, { timestamp: Date.now(), data: orders });
      res.setHeader("X-Cache", "MISS");
    }

    res.json(orders);
  } catch (error) {
    next(error);
  }
});

router.get("/:id", async (req, res, next) => {
  try {
    const order = await Order.findOne({
      where: { id: req.params.id, subAdminId: req.user.id },
      include: [
        { model: Table, as: "table", attributes: ["name", "code"] },
        { model: DeliveryAgent, as: "deliveryAgent", attributes: ["id", "name", "phone", "status", "vehicleDetails"] }
      ]
    });

    if (!order) {
      return res.status(404).json({ message: "Order not found" });
    }

    return res.json(order);
  } catch (error) {
    return next(error);
  }
});

router.post("/", async (req, res, next) => {
  try {
    const rawData = { ...req.body };
    if (rawData.table) {
      rawData.tableId = rawData.table;
    }
    if (rawData.address && !rawData.deliveryAddress) {
      rawData.deliveryAddress = rawData.address;
    }
    const orderData = { subAdminId: req.user.id };
    for (const field of ALLOWED_ORDER_UPDATE_FIELDS) {
      if (rawData[field] !== undefined) {
        orderData[field] = rawData[field];
      }
    }
    if (orderData.items) {
      orderData.items = sanitizeOrderItems(orderData.items);
    }
    if (orderData.tableId) {
      const table = await Table.findOne({ where: { id: orderData.tableId, subAdminId: req.user.id } });
      if (!table) {
        return res.status(400).json({ message: "Invalid table ID for this restaurant" });
      }
      if (!orderData.tableName) orderData.tableName = table.name;
    }
    if (orderData.deliveryAgentId) {
      const agent = await DeliveryAgent.findOne({ where: { id: orderData.deliveryAgentId, subAdminId: req.user.id } });
      if (!agent) {
        return res.status(400).json({ message: "Invalid delivery agent for this restaurant" });
      }
    }
    if (!orderData.orderNumber) {
      const randomSuffix = Math.random().toString(36).substring(2, 5).toUpperCase();
      orderData.orderNumber = `ORD-${Date.now().toString().slice(-6)}-${randomSuffix}`;
    }
    if (!orderData.customerName || !orderData.customerName.trim()) {
      orderData.customerName = "Walk-in Guest";
    }
    if (!orderData.customerPhone) {
      orderData.customerPhone = "";
    }
    if (orderData.status) {
      const normalizedStatus = String(orderData.status).trim().toLowerCase();
      orderData.status = ALLOWED_ORDER_STATUSES.includes(normalizedStatus) ? normalizedStatus : "preparing";
    }
    if (!orderData.status || orderData.status === "pending") {
      orderData.status = "preparing";
    }

    const order = await Order.create(orderData);

    // If order is Dine-In with tableId, mark table occupied
    if (order.tableId && order.orderType === "Dine In") {
      await Table.update(
        { status: "occupied" },
        { where: { id: order.tableId, subAdminId: req.user.id } }
      ).catch(() => {});
    }

    const populated = await Order.findOne({
      where: { id: order.id },
      include: [
        { model: Table, as: "table", attributes: ["name", "code"] },
        { model: DeliveryAgent, as: "deliveryAgent", attributes: ["id", "name", "phone", "status", "vehicleDetails"] }
      ]
    });

    invalidateOrdersCache(req.user.id);

    if (req.io) {
      const room = req.user.id.toString();
      const emitPayload = typeof populated?.toJSON === "function" ? populated.toJSON() : { ...populated };
      emitPayload.source = "panel";
      req.io.to(`admin:${room}`).emit("order_created", emitPayload);
      req.io.to(room).emit("order_created", sanitizePublicOrder(emitPayload));
      if (order.tableId) {
        req.io.to(`admin:${room}`).to(room).emit("catalog_updated");
      }
    }

    if (populated.customerPhone) {
      const subAdmin = await SubAdmin.findByPk(req.user.id);
      if (subAdmin && subAdmin.whatsAppConnected) {
        const clientUrl = getClientUrl(req);
        const receiptUrl = `${clientUrl}/receipt/${populated.orderNumber || populated.id}`;
        whatsappManager.sendOrderInvoice(req.user.id.toString(), populated.customerPhone, populated, subAdmin.name || "Store", receiptUrl).catch(err => console.error(err));
      }
    }

    res.status(201).json(populated);
  } catch (error) {
    next(error);
  }
});

const handleUpdateOrder = async (req, res, next) => {
  try {
    const existingOrder = await Order.findOne({
      where: { id: req.params.id, subAdminId: req.user.id }
    });
    if (!existingOrder) {
      return res.status(404).json({ message: "Order not found" });
    }

    const rawBody = { ...req.body };
    if (rawBody.table) {
      rawBody.tableId = rawBody.table;
    }
    if (rawBody.address && !rawBody.deliveryAddress) {
      rawBody.deliveryAddress = rawBody.address;
    }

    const updatePayload = {};
    for (const field of ALLOWED_ORDER_UPDATE_FIELDS) {
      if (rawBody[field] !== undefined) {
        updatePayload[field] = rawBody[field];
      }
    }

    if (updatePayload.items) {
      updatePayload.items = sanitizeOrderItems(updatePayload.items);
    }
    if (updatePayload.status !== undefined) {
      const normalizedStatus = String(updatePayload.status).trim().toLowerCase();
      if (!ALLOWED_ORDER_STATUSES.includes(normalizedStatus)) {
        return res.status(400).json({ message: "Invalid order status" });
      }
      updatePayload.status = normalizedStatus;
    }
    if (updatePayload.tableId) {
      const table = await Table.findOne({ where: { id: updatePayload.tableId, subAdminId: req.user.id } });
      if (!table) {
        return res.status(400).json({ message: "Invalid table ID for this restaurant" });
      }
      if (!updatePayload.tableName) updatePayload.tableName = table.name;
    }
    if (updatePayload.deliveryAgentId) {
      const agent = await DeliveryAgent.findOne({ where: { id: updatePayload.deliveryAgentId, subAdminId: req.user.id } });
      if (!agent) {
        return res.status(400).json({ message: "Invalid delivery agent for this restaurant" });
      }
    }

    const previousTableId = existingOrder.tableId;
    const previousStatus = String(existingOrder.status || "").trim().toLowerCase();

    await Order.update(updatePayload, {
      where: { id: req.params.id, subAdminId: req.user.id }
    });

    const order = await Order.findOne({
      where: { id: req.params.id, subAdminId: req.user.id },
      include: [
        { model: Table, as: "table", attributes: ["name", "code"] },
        { model: DeliveryAgent, as: "deliveryAgent", attributes: ["id", "name", "phone", "status", "vehicleDetails"] }
      ]
    });

    let tableChanged = false;
    // Release old table if order moved off it
    if (previousTableId && String(previousTableId) !== String(order.tableId || "")) {
      const released = await releaseTableIfIdle(previousTableId, req.user.id, order.id);
      if (released) tableChanged = true;
    }

    // Auto-release current table if completed, delivered, or cancelled
    if (order.tableId && ["completed", "delivered", "cancelled"].includes(order.status)) {
      const released = await releaseTableIfIdle(order.tableId, req.user.id, order.id);
      if (released) tableChanged = true;
    }

    invalidateOrdersCache(req.user.id);

    if (req.io) {
      const room = req.user.id.toString();
      req.io.to(`admin:${room}`).emit("order_updated", order);
      req.io.to(room).emit("order_updated", sanitizePublicOrder(order));
      if (tableChanged || (order.tableId && ["completed", "delivered", "cancelled"].includes(order.status))) {
        req.io.to(`admin:${room}`).to(room).emit("catalog_updated");
      }
      if (order.deliveryAgentId) {
        req.io.to(`delivery:${order.deliveryAgentId.toString()}`).emit("order_updated", order);
      }
    }

    notifyOrderReady({ req, order, previousStatus }).catch((err) =>
      console.error("notifyOrderReady error:", err.message)
    );

    return res.json(order);
  } catch (error) {
    console.error(error);
    return next(error);
  }
};

router.post("/:id", handleUpdateOrder);
router.patch("/:id", handleUpdateOrder);
router.put("/:id", handleUpdateOrder);

router.delete("/:id", async (req, res, next) => {
  try {
    const order = await Order.findOne({ where: { id: req.params.id, subAdminId: req.user.id } });
    if (!order) {
      return res.status(404).json({ message: "Order not found" });
    }

    const tableId = order.tableId;
    await Order.destroy({ where: { id: req.params.id, subAdminId: req.user.id } });

    if (tableId) {
      await releaseTableIfIdle(tableId, req.user.id, null);
    }

    invalidateOrdersCache(req.user.id);

    if (req.io) {
      const room = req.user.id.toString();
      req.io.to(`admin:${room}`).to(room).emit("order_deleted", { orderId: req.params.id });
      if (tableId) {
        req.io.to(`admin:${room}`).to(room).emit("catalog_updated");
      }
    }

    return res.status(204).send();
  } catch (error) {
    return next(error);
  }
});

export default router;
