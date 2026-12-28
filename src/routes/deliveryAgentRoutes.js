import { Router } from "express";
import { Op } from "sequelize";
import { requireAuth } from "../middleware/auth.js";
import { DeliveryAgent } from "../models/DeliveryAgent.js";
import { Order } from "../models/Order.js";
import { Table } from "../models/Table.js";
import { invalidateOrdersCache } from "./orderRoutes.js";
import { invalidateAuthStatusCache } from "../middleware/auth.js";
import { pickAllowed, sanitizePublicOrder } from "../lib/security.js";

const router = Router();
const ALLOWED_AGENT_STATUSES = new Set(["available", "offline", "on-delivery", "busy"]);
const ALLOWED_AGENT_FIELDS = ["name", "phone", "pin", "vehicleDetails", "status", "email"];

// -----------------------------------------------------
// DELIVERY AGENT OWN ROUTES (Logged in as agent)
// -----------------------------------------------------

// Get assigned orders for logged-in delivery agent
router.get("/my-orders", requireAuth(["delivery_agent"]), async (req, res, next) => {
  try {
    const orders = await Order.findAll({
      where: {
        deliveryAgentId: req.user.id,
        status: {
          [Op.in]: ["preparing", "ready", "out_for_delivery"]
        }
      },
      order: [["createdAt", "DESC"]]
    });
    res.json(orders);
  } catch (error) {
    next(error);
  }
});

// Update order status (e.g. out_for_delivery, delivered)
router.patch("/my-orders/:orderId/status", requireAuth(["delivery_agent"]), async (req, res, next) => {
  try {
    const { status } = req.body;
    if (!["out_for_delivery", "delivered"].includes(status)) {
      return res.status(400).json({ message: "Invalid status update" });
    }

    const order = await Order.findOne({
      where: { id: req.params.orderId, deliveryAgentId: req.user.id }
    });

    if (!order) {
      return res.status(404).json({ message: "Order not found" });
    }

    order.status = status;
    await order.save();

    if (status === "delivered" && order.tableId) {
      const remaining = await Order.count({
        where: {
          tableId: order.tableId,
          subAdminId: order.subAdminId,
          status: { [Op.in]: ["pending", "preparing"] },
          id: { [Op.ne]: order.id }
        }
      });
      if (remaining === 0) {
        await Table.update({ status: "available" }, { where: { id: order.tableId, subAdminId: order.subAdminId } }).catch(() => {});
      }
    }

    invalidateOrdersCache(order.subAdminId);

    if (req.io) {
      req.io.to(`admin:${order.subAdminId.toString()}`).emit("order_updated", order);
      req.io.to(order.subAdminId.toString()).emit("order_updated", sanitizePublicOrder(order));
    }

    res.json(order);
  } catch (error) {
    next(error);
  }
});

// Update agent's own status (available / offline / on-delivery)
router.patch("/my-status", requireAuth(["delivery_agent"]), async (req, res, next) => {
  try {
    const status = String(req.body.status || "").trim().toLowerCase();
    if (!ALLOWED_AGENT_STATUSES.has(status)) {
      return res.status(400).json({ message: "Invalid status value" });
    }
    const agent = await DeliveryAgent.findByPk(req.user.id);
    if (!agent) {
      return res.status(404).json({ message: "Agent not found" });
    }
    agent.status = status;
    await agent.save();
    res.json(agent);
  } catch (error) {
    next(error);
  }
});

// Agent updates location (MUST remain before subadmin middleware)
router.patch("/my-location", requireAuth(["delivery_agent"]), async (req, res, next) => {
  try {
    if (req.user.role !== "delivery_agent") {
      return res.status(403).json({ message: "Only agents can update their location" });
    }
    
    const { lat, lng } = req.body;
    if (typeof lat !== 'number' || typeof lng !== 'number') {
      return res.status(400).json({ message: "Invalid coordinates" });
    }

    const agent = await DeliveryAgent.findByPk(req.user.id);
    if (!agent) {
      return res.status(404).json({ message: "Agent not found" });
    }

    await agent.update({ lastLat: lat, lastLng: lng });

    if (req.io) {
      req.io.to(`admin:${agent.subAdminId.toString()}`).emit("rider_moved", {
        agentId: agent.id,
        lat,
        lng,
        name: agent.name
      });
    }

    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

// -----------------------------------------------------
// SUBADMIN ROUTES FOR MANAGING AGENTS
// -----------------------------------------------------
router.use(requireAuth(["subadmin"]));

router.get("/", async (req, res, next) => {
  try {
    const agents = await DeliveryAgent.findAll({
      where: { subAdminId: req.user.id },
      order: [["createdAt", "DESC"]]
    });
    res.json(agents);
  } catch (error) {
    next(error);
  }
});

router.post("/", async (req, res, next) => {
  try {
    const agentData = { ...pickAllowed(req.body, ALLOWED_AGENT_FIELDS), subAdminId: req.user.id };
    if (!agentData.phone || !agentData.pin) {
      return res.status(400).json({ message: "Phone and PIN are required" });
    }

    // check if phone exists for this subadmin
    const existing = await DeliveryAgent.findOne({
      where: { phone: agentData.phone, subAdminId: req.user.id }
    });
    if (existing) {
      return res.status(400).json({ message: "Agent with this phone number already exists" });
    }

    const agent = await DeliveryAgent.create(agentData);
    res.status(201).json(agent);
  } catch (error) {
    next(error);
  }
});

router.patch("/:id", async (req, res, next) => {
  try {
    const agent = await DeliveryAgent.findOne({
      where: { id: req.params.id, subAdminId: req.user.id }
    });
    if (!agent) {
      return res.status(404).json({ message: "Delivery agent not found" });
    }

    const updateData = pickAllowed(req.body, ALLOWED_AGENT_FIELDS);
    if (updateData.phone && updateData.phone !== agent.phone) {
      const existing = await DeliveryAgent.findOne({
        where: { phone: updateData.phone, subAdminId: req.user.id }
      });
      if (existing) {
        return res.status(400).json({ message: "Agent with this phone number already exists" });
      }
    }

    await agent.update(updateData);
    invalidateAuthStatusCache(agent.id);
    res.json(agent);
  } catch (error) {
    next(error);
  }
});

router.delete("/:id", async (req, res, next) => {
  try {
    const agent = await DeliveryAgent.findOne({
      where: { id: req.params.id, subAdminId: req.user.id }
    });
    if (!agent) {
      return res.status(404).json({ message: "Delivery agent not found" });
    }
    invalidateAuthStatusCache(agent.id);
    await agent.destroy();
    res.status(204).send();
  } catch (error) {
    next(error);
  }
});

export default router;
