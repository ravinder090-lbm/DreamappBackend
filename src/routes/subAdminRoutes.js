import { Router } from "express";
import { requireAuth, invalidateAuthStatusCache } from "../middleware/auth.js";
import { SubAdmin } from "../models/SubAdmin.js";
import { Order } from "../models/Order.js";
import { Table } from "../models/Table.js";
import { Category } from "../models/Category.js";
import { MenuItem } from "../models/MenuItem.js";
import { Banner } from "../models/Banner.js";
import { Booking } from "../models/Booking.js";
import { DeliveryAgent } from "../models/DeliveryAgent.js";
import { User } from "../models/User.js";
import { sequelize } from "../lib/db.js";
import { pickAllowed, clampPagination } from "../lib/security.js";
import { invalidatePublicCatalogCache, invalidateWaiterCache } from "./publicRoutes.js";
import { invalidateOrdersCache } from "./orderRoutes.js";

const SENSITIVE_SUBADMIN_ATTRS = ["password", "waiterPassword", "waiterPin", "resetPasswordOtp", "resetPasswordOtpExpires"];
const ALLOWED_SUBADMIN_FIELDS = [
  "name",
  "logo",
  "email",
  "phone",
  "password",
  "status",
  "whatsAppNumber",
  "address",
  "deliveryRadius",
  "lat",
  "lng",
  "themeColor",
  "publicMenuTheme",
  "waiterTone",
  "orderTone",
  "waiterPin",
  "waiterName",
  "waiterPassword",
  "waiters",
  "enableDineIn",
  "enableTakeAway",
  "enableDelivery",
  "enableCOD",
  "autoAcceptOrders",
  "sgstPercent",
  "cgstPercent",
  "deliveryCharges",
  "subscriptionPlanId",
  "subscriptionStatus",
];

const router = Router();

router.use(requireAuth(["superadmin"]));

router.get("/", async (req, res, next) => {
  try {
    // Support ?limit=0 used by Super Admin overview stats (safely capped at 500)
    const rawLimit = req.query.limit !== undefined ? parseInt(req.query.limit, 10) : NaN;
    const isAllRequest = rawLimit === 0;
    const { limit, offset } = isAllRequest
      ? { limit: 500, offset: 0 }
      : clampPagination(req.query, 15, 100);

    const subAdmins = await SubAdmin.findAll({
      attributes: { exclude: SENSITIVE_SUBADMIN_ATTRS },
      order: [["createdAt", "DESC"]],
      include: ["subscriptionPlan"],
      limit,
      offset,
    });
    res.json(subAdmins);
  } catch (error) {
    next(error);
  }
});

router.post("/", async (req, res, next) => {
  try {
    const data = pickAllowed(req.body, ALLOWED_SUBADMIN_FIELDS);
    if (!data.password || typeof data.password !== "string" || data.password.trim().length < 6) {
      return res.status(400).json({ message: "Password must be at least 6 characters long" });
    }
    const created = await SubAdmin.create(data);
    const safeSubAdmin = await SubAdmin.findByPk(created.id, {
      attributes: { exclude: SENSITIVE_SUBADMIN_ATTRS },
      include: ["subscriptionPlan"],
    });
    return res.status(201).json(safeSubAdmin);
  } catch (error) {
    return next(error);
  }
});

router.post("/:id", async (req, res, next) => {
  try {
    const subAdmin = await SubAdmin.findByPk(req.params.id);
    if (!subAdmin) {
      return res.status(404).json({ message: "Subadmin not found" });
    }

    const updateData = pickAllowed(req.body, ALLOWED_SUBADMIN_FIELDS);
    if (updateData.password !== undefined) {
      if (typeof updateData.password === "string" && updateData.password.trim().length > 0) {
        if (updateData.password.trim().length < 6) {
          return res.status(400).json({ message: "Password must be at least 6 characters long" });
        }
        updateData.password = updateData.password.trim();
      } else {
        delete updateData.password;
      }
    }
    if (updateData.waiterPassword !== undefined && !String(updateData.waiterPassword || "").trim()) {
      delete updateData.waiterPassword;
    }

    // Use instance.save() so Sequelize beforeSave hooks hash password/waiterPassword properly
    subAdmin.set(updateData);
    await subAdmin.save();

    const safeSubAdmin = await SubAdmin.findByPk(req.params.id, {
      attributes: { exclude: SENSITIVE_SUBADMIN_ATTRS },
      include: ["subscriptionPlan"],
    });
    invalidateAuthStatusCache(req.params.id);
    invalidatePublicCatalogCache(req.params.id);
    invalidateWaiterCache(req.params.id);
    invalidateOrdersCache(req.params.id);
    return res.json(safeSubAdmin);
  } catch (error) {
    return next(error);
  }
});

router.delete("/:id", async (req, res, next) => {
  const transaction = await sequelize.transaction();
  try {
    const subAdmin = await SubAdmin.findByPk(req.params.id, { transaction });

    if (!subAdmin) {
      await transaction.rollback();
      return res.status(404).json({ message: "Subadmin not found" });
    }

    const subAdminId = req.params.id;

    // Delete all child records to satisfy PostgreSQL foreign key integrity
    // (Note: Task model has no subAdminId column, so querying it previously aborted the PG transaction)
    await Order.destroy({ where: { subAdminId }, transaction });
    await Booking.destroy({ where: { subAdminId }, transaction });
    await MenuItem.destroy({ where: { subAdminId }, transaction });
    await Category.destroy({ where: { subAdminId }, transaction });
    await Table.destroy({ where: { subAdminId }, transaction });
    await DeliveryAgent.destroy({ where: { subAdminId }, transaction });
    await Banner.destroy({ where: { subAdminId }, transaction });
    await User.destroy({ where: { subAdminId }, transaction });

    await SubAdmin.destroy({ where: { id: subAdminId }, transaction });

    await transaction.commit();
    invalidateAuthStatusCache(subAdminId);
    invalidatePublicCatalogCache(subAdminId);
    invalidateWaiterCache(subAdminId);
    invalidateOrdersCache(subAdminId);
    return res.status(204).send();
  } catch (error) {
    await transaction.rollback();
    return next(error);
  }
});

export default router;
