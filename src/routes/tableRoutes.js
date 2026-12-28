import { Router } from "express";
import { Op } from "sequelize";
import { requireAuth } from "../middleware/auth.js";
import { Table } from "../models/Table.js";
import { SubAdmin } from "../models/SubAdmin.js";
import { Order } from "../models/Order.js";
import { pickAllowed, clampPagination, escapeLike } from "../lib/security.js";

const router = Router();
const tableTypes = new Set(["table", "room"]);
const ALLOWED_TABLE_FIELDS = ["name", "code", "capacity", "status", "qrCode", "tableType", "section", "floor"];

function hasValidTableType(tableType) {
  return tableType === undefined || tableTypes.has(tableType);
}

router.use(requireAuth(["subadmin"]));

router.get("/", async (req, res, next) => {
  try {
    const { limit, offset } = clampPagination(req.query, 15, 100);
    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";

    const options = {
      where: { subAdminId: req.user.id },
      order: [["createdAt", "DESC"]],
      limit,
      offset,
    };

    if (search) {
      const safeSearch = escapeLike(search);
      options.where[Op.or] = [
        { name: { [Op.iLike]: `%${safeSearch}%` } },
        { code: { [Op.iLike]: `%${safeSearch}%` } }
      ];
    }

    const tables = await Table.findAll(options);
    res.json(tables);
  } catch (error) {
    next(error);
  }
});

router.get("/:id", async (req, res, next) => {
  try {
    const table = await Table.findOne({ where: { id: req.params.id, subAdminId: req.user.id } });

    if (!table) {
      return res.status(404).json({ message: "Table not found" });
    }

    return res.json(table);
  } catch (error) {
    return next(error);
  }
});

router.post("/", async (req, res, next) => {
  try {
    if (!hasValidTableType(req.body.tableType)) {
      return res.status(400).json({ message: "Location type must be either table or room" });
    }

    const subAdmin = await SubAdmin.findByPk(req.user.id, { include: ["subscriptionPlan"] });
    let limit = 2; // Default free tier limit
    if (subAdmin && subAdmin.subscriptionPlan && subAdmin.subscriptionPlan.tableLimit !== null) {
      limit = subAdmin.subscriptionPlan.tableLimit;
    }

    if (limit !== null) {
      const tableCount = await Table.count({ where: { subAdminId: req.user.id } });
      if (tableCount >= limit) {
        return res.status(403).json({ message: "Table limit reached. Please purchase a plan to add more tables." });
      }
    }

    const data = pickAllowed(req.body, ALLOWED_TABLE_FIELDS);
    const table = await Table.create({
      ...data,
      tableType: data.tableType || "table",
      subAdminId: req.user.id
    });
    res.status(201).json(table);
  } catch (error) {
    next(error);
  }
});

router.post("/:id", async (req, res, next) => {
  try {
    if (!hasValidTableType(req.body.tableType)) {
      return res.status(400).json({ message: "Location type must be either table or room" });
    }

    const updateData = pickAllowed(req.body, ALLOWED_TABLE_FIELDS);
    const [updatedCount] = await Table.update(updateData, {
      where: { id: req.params.id, subAdminId: req.user.id }
    });

    if (updatedCount === 0) {
      return res.status(404).json({ message: "Table not found" });
    }

    const table = await Table.findOne({ where: { id: req.params.id, subAdminId: req.user.id } });
    return res.json(table);
  } catch (error) {
    return next(error);
  }
});

router.delete("/:id", async (req, res, next) => {
  try {
    const table = await Table.findOne({
      where: { id: req.params.id, subAdminId: req.user.id }
    });

    if (!table) {
      return res.status(404).json({ message: "Table not found" });
    }

    // Check if table has active orders
    const activeOrder = await Order.findOne({
      where: {
        tableId: req.params.id,
        subAdminId: req.user.id,
        status: { [Op.in]: ["pending", "preparing"] }
      }
    });

    if (activeOrder) {
      return res.status(400).json({
        message: "Cannot delete this table/room while it has active pending or preparing orders."
      });
    }

    // Nullify tableId in completed/cancelled orders to preserve historical records
    await Order.update(
      { tableId: null },
      { where: { tableId: req.params.id, subAdminId: req.user.id } }
    );

    await table.destroy();
    return res.status(204).send();
  } catch (error) {
    return next(error);
  }
});

export default router;
