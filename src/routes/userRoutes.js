import { Router } from "express";
import { Op } from "sequelize";
import { requireAuth } from "../middleware/auth.js";
import { User } from "../models/User.js";
import { pickAllowed, clampPagination, escapeLike } from "../lib/security.js";

const router = Router();
const ALLOWED_USER_FIELDS = ["name", "email", "phone", "address", "status", "notes"];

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
        { email: { [Op.iLike]: `%${safeSearch}%` } },
        { phone: { [Op.iLike]: `%${safeSearch}%` } },
      ];
    }

    const users = await User.findAll(options);
    res.json(users);
  } catch (error) {
    next(error);
  }
});

router.get("/:id", async (req, res, next) => {
  try {
    const user = await User.findOne({ where: { id: req.params.id, subAdminId: req.user.id } });
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }
    return res.json(user);
  } catch (error) {
    return next(error);
  }
});

router.post("/", async (req, res, next) => {
  try {
    const data = pickAllowed(req.body, ALLOWED_USER_FIELDS);
    const user = await User.create({ ...data, subAdminId: req.user.id });
    res.status(201).json(user);
  } catch (error) {
    next(error);
  }
});

router.post("/:id", async (req, res, next) => {
  try {
    const updateData = pickAllowed(req.body, ALLOWED_USER_FIELDS);
    const [updatedCount] = await User.update(updateData, {
      where: { id: req.params.id, subAdminId: req.user.id },
    });

    if (updatedCount === 0) {
      return res.status(404).json({ message: "User not found" });
    }

    const user = await User.findOne({ where: { id: req.params.id, subAdminId: req.user.id } });
    return res.json(user);
  } catch (error) {
    return next(error);
  }
});

router.delete("/:id", async (req, res, next) => {
  try {
    const user = await User.findOne({ where: { id: req.params.id, subAdminId: req.user.id } });
    if (!user) {
      return res.status(404).json({ message: "User not found" });
    }
    await User.destroy({ where: { id: req.params.id, subAdminId: req.user.id } });
    return res.status(204).send();
  } catch (error) {
    return next(error);
  }
});

export default router;
