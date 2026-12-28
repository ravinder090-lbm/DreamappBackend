import { Router } from "express";
import { Op } from "sequelize";
import { requireAuth } from "../middleware/auth.js";
import { Category } from "../models/Category.js";
import { MenuItem } from "../models/MenuItem.js";
import { Banner } from "../models/Banner.js";
import { SubAdmin } from "../models/SubAdmin.js";
import { invalidatePublicCatalogCache } from "./publicRoutes.js";
import { pickAllowed, clampPagination, createBoundedCache } from "../lib/security.js";

const router = Router();

const catalogCache = createBoundedCache(500);
const ALLOWED_CATEGORY_FIELDS = ["name", "description", "image"];
const ALLOWED_MENU_ITEM_FIELDS = [
  "name",
  "price",
  "categoryId",
  "description",
  "image",
  "foodType",
  "available",
];
const ALLOWED_BANNER_FIELDS = ["title", "description", "image", "status"];

export function invalidateCatalogCache(subAdminId) {
  if (subAdminId) {
    const sid = subAdminId.toString();
    const prefix = `${sid}_`;
    for (const key of catalogCache.keys()) {
      if (key === sid || key.startsWith(prefix)) {
        catalogCache.delete(key);
      }
    }
    invalidatePublicCatalogCache(subAdminId);
  }
}

router.use(requireAuth(["subadmin"]));

router.get("/", async (req, res, next) => {
  try {
    const { page, limit } = clampPagination(req.query, 15, 100);
    const type = req.query.type; // 'categories', 'menu-items', or 'banners'
    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const cacheKey = `${req.user.id}_${type || 'full'}_${page}_${limit}`;

    // Fast cache hit for queries without search filter
    if (!search) {
      const cached = catalogCache.get(cacheKey);
      if (cached && (Date.now() - cached.timestamp < 60000)) {
        res.setHeader("X-Cache", "HIT");
        return res.json(cached.data);
      }
    }

    if (type) {
      let items;
      const options = {
        where: { subAdminId: req.user.id },
        order: [["createdAt", "DESC"]]
      };

      if (limit > 0) {
        options.limit = limit;
        options.offset = (page - 1) * limit;
      }

      if (type === "categories") {
        if (search) {
          options.where[Op.or] = [
            { name: { [Op.iLike]: `%${search}%` } },
            { description: { [Op.iLike]: `%${search}%` } }
          ];
        }
        items = await Category.findAll(options);
      } else if (type === "menu-items") {
        options.include = [{ model: Category, as: "category" }];
        if (search) {
          options.where[Op.or] = [
            { name: { [Op.iLike]: `%${search}%` } },
            { description: { [Op.iLike]: `%${search}%` } }
          ];
        }
        items = await MenuItem.findAll(options);
      } else if (type === "banners") {
        if (search) {
          options.where[Op.or] = [
            { title: { [Op.iLike]: `%${search}%` } },
            { description: { [Op.iLike]: `%${search}%` } }
          ];
        }
        items = await Banner.findAll(options);
      } else {
        return res.status(400).json({ message: "Invalid type parameter" });
      }

      const responseData = { [type]: items };
      if (!search) {
        catalogCache.set(cacheKey, { timestamp: Date.now(), data: responseData });
      }
      res.setHeader("X-Cache", "MISS");
      return res.json(responseData);
    }

    const [categories, menuItems, banners] = await Promise.all([
      Category.findAll({ where: { subAdminId: req.user.id }, order: [["createdAt", "DESC"]] }),
      MenuItem.findAll({ where: { subAdminId: req.user.id }, include: [{ model: Category, as: "category" }], order: [["createdAt", "DESC"]] }),
      Banner.findAll({ where: { subAdminId: req.user.id }, order: [["createdAt", "DESC"]] }),
    ]);

    const catalogData = { categories, menuItems, banners };
    if (!search) {
      catalogCache.set(cacheKey, { timestamp: Date.now(), data: catalogData });
    }
    res.setHeader("X-Cache", "MISS");

    res.json(catalogData);
  } catch (error) {
    next(error);
  }
});

router.post("/categories", async (req, res, next) => {
  try {
    const data = pickAllowed(req.body, ALLOWED_CATEGORY_FIELDS);
    const category = await Category.create({ ...data, subAdminId: req.user.id });
    invalidateCatalogCache(req.user.id);
    if (req.io) {
      req.io.to(`admin:${req.user.id.toString()}`).to(req.user.id.toString()).emit("catalog_updated");
    }
    res.status(201).json(category);
  } catch (error) {
    next(error);
  }
});

router.post("/categories/:id", async (req, res, next) => {
  try {
    const updateData = pickAllowed(req.body, ALLOWED_CATEGORY_FIELDS);
    const [updatedCount] = await Category.update(updateData, {
      where: { id: req.params.id, subAdminId: req.user.id }
    });

    if (updatedCount === 0) {
      return res.status(404).json({ message: "Category not found" });
    }

    const category = await Category.findOne({ where: { id: req.params.id, subAdminId: req.user.id } });

    invalidateCatalogCache(req.user.id);
    if (req.io) {
      req.io.to(`admin:${req.user.id.toString()}`).to(req.user.id.toString()).emit("catalog_updated");
    }
    return res.json(category);
  } catch (error) {
    return next(error);
  }
});

router.get("/categories/:id", async (req, res, next) => {
  try {
    const category = await Category.findOne({ where: { id: req.params.id, subAdminId: req.user.id } });

    if (!category) {
      return res.status(404).json({ message: "Category not found" });
    }

    const menuItems = await MenuItem.findAll({
      where: { categoryId: req.params.id, subAdminId: req.user.id },
      order: [["createdAt", "DESC"]]
    });

    return res.json({ category, menuItems });
  } catch (error) {
    return next(error);
  }
});

router.delete("/categories/:id", async (req, res, next) => {
  try {
    const category = await Category.findOne({ where: { id: req.params.id, subAdminId: req.user.id } });

    if (!category) {
      return res.status(404).json({ message: "Category not found" });
    }

    const itemCount = await MenuItem.count({ where: { categoryId: req.params.id, subAdminId: req.user.id } });
    if (itemCount > 0) {
      return res.status(400).json({ 
        message: `Cannot delete category "${category.name}" because it still contains ${itemCount} menu item(s). Please move or delete the items first.` 
      });
    }

    await Category.destroy({ where: { id: req.params.id, subAdminId: req.user.id } });

    invalidateCatalogCache(req.user.id);
    if (req.io) {
      req.io.to(`admin:${req.user.id.toString()}`).to(req.user.id.toString()).emit("catalog_updated");
    }
    return res.status(204).send();
  } catch (error) {
    return next(error);
  }
});

router.post("/menu-items", async (req, res, next) => {
  try {
    const subAdmin = await SubAdmin.findByPk(req.user.id, { include: ["subscriptionPlan"] });
    let limit = 10; // Default free tier limit
    if (subAdmin && subAdmin.subscriptionPlan && subAdmin.subscriptionPlan.menuLimit !== null) {
      limit = subAdmin.subscriptionPlan.menuLimit;
    }

    if (limit !== null) {
      const menuCount = await MenuItem.count({ where: { subAdminId: req.user.id } });
      if (menuCount >= limit) {
        return res.status(403).json({ message: "Menu item limit reached. Please purchase a plan to add more." });
      }
    }

    const data = pickAllowed(req.body, ALLOWED_MENU_ITEM_FIELDS);
    if (req.body.category && !data.categoryId) {
      data.categoryId = req.body.category;
    }
    if (data.categoryId) {
      const cat = await Category.findOne({ where: { id: data.categoryId, subAdminId: req.user.id } });
      if (!cat) {
        return res.status(400).json({ message: "Invalid category for this restaurant" });
      }
    }
    const menuItem = await MenuItem.create({ ...data, subAdminId: req.user.id });
    const populatedMenuItem = await MenuItem.findOne({
      where: { id: menuItem.id },
      include: [{ model: Category, as: "category" }]
    });
    invalidateCatalogCache(req.user.id);
    if (req.io) {
      req.io.to(`admin:${req.user.id.toString()}`).to(req.user.id.toString()).emit("catalog_updated");
    }
    res.status(201).json(populatedMenuItem);
  } catch (error) {
    next(error);
  }
});

router.get("/menu-items/:id", async (req, res, next) => {
  try {
    const menuItem = await MenuItem.findOne({
      where: { id: req.params.id, subAdminId: req.user.id },
      include: [{ model: Category, as: "category" }]
    });

    if (!menuItem) {
      return res.status(404).json({ message: "Menu item not found" });
    }

    return res.json(menuItem);
  } catch (error) {
    return next(error);
  }
});

router.post("/menu-items/:id", async (req, res, next) => {
  try {
    const updateData = pickAllowed(req.body, ALLOWED_MENU_ITEM_FIELDS);
    if (req.body.category && !updateData.categoryId) {
      updateData.categoryId = req.body.category;
    }
    if (updateData.categoryId) {
      const cat = await Category.findOne({ where: { id: updateData.categoryId, subAdminId: req.user.id } });
      if (!cat) {
        return res.status(400).json({ message: "Invalid category for this restaurant" });
      }
    }
    const [updatedCount] = await MenuItem.update(updateData, {
      where: { id: req.params.id, subAdminId: req.user.id }
    });

    if (updatedCount === 0) {
      return res.status(404).json({ message: "Menu item not found" });
    }

    const menuItem = await MenuItem.findOne({
      where: { id: req.params.id, subAdminId: req.user.id },
      include: [{ model: Category, as: "category" }]
    });

    invalidateCatalogCache(req.user.id);
    if (req.io) {
      req.io.to(`admin:${req.user.id.toString()}`).to(req.user.id.toString()).emit("catalog_updated");
    }
    return res.json(menuItem);
  } catch (error) {
    return next(error);
  }
});

router.delete("/menu-items/:id", async (req, res, next) => {
  try {
    const menuItem = await MenuItem.findOne({ where: { id: req.params.id, subAdminId: req.user.id } });

    if (!menuItem) {
      return res.status(404).json({ message: "Menu item not found" });
    }

    await MenuItem.destroy({ where: { id: req.params.id, subAdminId: req.user.id } });

    invalidateCatalogCache(req.user.id);
    if (req.io) {
      req.io.to(`admin:${req.user.id.toString()}`).to(req.user.id.toString()).emit("catalog_updated");
    }
    return res.status(204).send();
  } catch (error) {
    return next(error);
  }
});

router.post("/banners", async (req, res, next) => {
  try {
    const subAdmin = await SubAdmin.findByPk(req.user.id, { include: ["subscriptionPlan"] });
    let limit = 1; // Default free tier limit
    if (subAdmin && subAdmin.subscriptionPlan && subAdmin.subscriptionPlan.bannerLimit !== null) {
      limit = subAdmin.subscriptionPlan.bannerLimit;
    }

    if (limit !== null) {
      const bannerCount = await Banner.count({ where: { subAdminId: req.user.id } });
      if (bannerCount >= limit) {
        return res.status(403).json({ message: "Banner limit reached. Please purchase a plan to add more." });
      }
    }

    const data = pickAllowed(req.body, ALLOWED_BANNER_FIELDS);
    const banner = await Banner.create({ ...data, subAdminId: req.user.id });
    invalidateCatalogCache(req.user.id);
    if (req.io) {
      req.io.to(`admin:${req.user.id.toString()}`).to(req.user.id.toString()).emit("catalog_updated");
    }
    res.status(201).json(banner);
  } catch (error) {
    next(error);
  }
});

router.get("/banners/:id", async (req, res, next) => {
  try {
    const banner = await Banner.findOne({ where: { id: req.params.id, subAdminId: req.user.id } });

    if (!banner) {
      return res.status(404).json({ message: "Banner not found" });
    }

    return res.json(banner);
  } catch (error) {
    return next(error);
  }
});

router.post("/banners/:id", async (req, res, next) => {
  try {
    const updateData = pickAllowed(req.body, ALLOWED_BANNER_FIELDS);
    const [updatedCount] = await Banner.update(updateData, {
      where: { id: req.params.id, subAdminId: req.user.id }
    });

    if (updatedCount === 0) {
      return res.status(404).json({ message: "Banner not found" });
    }

    const banner = await Banner.findOne({ where: { id: req.params.id, subAdminId: req.user.id } });

    invalidateCatalogCache(req.user.id);
    if (req.io) {
      req.io.to(`admin:${req.user.id.toString()}`).to(req.user.id.toString()).emit("catalog_updated");
    }
    return res.json(banner);
  } catch (error) {
    return next(error);
  }
});

router.delete("/banners/:id", async (req, res, next) => {
  try {
    const banner = await Banner.findOne({ where: { id: req.params.id, subAdminId: req.user.id } });

    if (!banner) {
      return res.status(404).json({ message: "Banner not found" });
    }

    await Banner.destroy({ where: { id: req.params.id, subAdminId: req.user.id } });

    invalidateCatalogCache(req.user.id);
    if (req.io) {
      req.io.to(`admin:${req.user.id.toString()}`).to(req.user.id.toString()).emit("catalog_updated");
    }
    return res.status(204).send();
  } catch (error) {
    return next(error);
  }
});

export default router;
