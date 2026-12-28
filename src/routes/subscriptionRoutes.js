import { Router } from "express";
import { requireAuth } from "../middleware/auth.js";
import { SubscriptionPlan } from "../models/SubscriptionPlan.js";
import { pickAllowed } from "../lib/security.js";

const router = Router();
const ALLOWED_PLAN_FIELDS = [
  "name",
  "price",
  "durationDays",
  "tableLimit",
  "menuLimit",
  "bannerLimit",
  "description",
  "features",
  "status",
  "isPopular",
];

// Everyone authenticated can view plans
router.get("/", requireAuth(["superadmin", "subadmin"]), async (req, res, next) => {
  try {
    const plans = await SubscriptionPlan.findAll({
      order: [["price", "ASC"]],
    });
    res.json(plans);
  } catch (error) {
    next(error);
  }
});

router.post("/", requireAuth(["superadmin"]), async (req, res, next) => {
  try {
    const data = pickAllowed(req.body, ALLOWED_PLAN_FIELDS);
    const plan = await SubscriptionPlan.create(data);
    res.status(201).json(plan);
  } catch (error) {
    next(error);
  }
});

router.put("/:id", requireAuth(["superadmin"]), async (req, res, next) => {
  try {
    const updateData = pickAllowed(req.body, ALLOWED_PLAN_FIELDS);
    const [updatedCount] = await SubscriptionPlan.update(updateData, {
      where: { id: req.params.id },
    });

    if (updatedCount === 0) {
      return res.status(404).json({ message: "Subscription plan not found" });
    }

    const plan = await SubscriptionPlan.findByPk(req.params.id);
    return res.json(plan);
  } catch (error) {
    return next(error);
  }
});

router.delete("/:id", requireAuth(["superadmin"]), async (req, res, next) => {
  try {
    const plan = await SubscriptionPlan.findByPk(req.params.id);
    if (!plan) {
      return res.status(404).json({ message: "Subscription plan not found" });
    }
    await SubscriptionPlan.destroy({ where: { id: req.params.id } });
    return res.status(204).send();
  } catch (error) {
    return next(error);
  }
});

export default router;
