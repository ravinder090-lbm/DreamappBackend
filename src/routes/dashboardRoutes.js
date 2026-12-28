import { Router } from "express";
import { Op, fn, col } from "sequelize";
import { requireAuth } from "../middleware/auth.js";
import { Order } from "../models/Order.js";
import { User } from "../models/User.js";
import { Table } from "../models/Table.js";
import { Category } from "../models/Category.js";
import { MenuItem } from "../models/MenuItem.js";

const router = Router();

router.use(requireAuth(["subadmin"]));

router.get("/", async (req, res, next) => {
  try {
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
    sevenDaysAgo.setHours(0, 0, 0, 0);

    const [
      ordersCount,
      usersCount,
      tablesCount,
      categoriesCount,
      menuItemsCount,
      ordersInLast7Days,
      statusGroups,
    ] = await Promise.all([
      Order.count({ where: { subAdminId: req.user.id } }),
      User.count({ where: { subAdminId: req.user.id } }),
      Table.count({ where: { subAdminId: req.user.id } }),
      Category.count({ where: { subAdminId: req.user.id } }),
      MenuItem.count({ where: { subAdminId: req.user.id } }),

      Order.findAll({
        where: {
          subAdminId: req.user.id,
          createdAt: { [Op.gte]: sevenDaysAgo },
        },
        attributes: ["total", "createdAt"],
        raw: true,
      }),

      Order.findAll({
        where: { subAdminId: req.user.id },
        attributes: [
          "status",
          [fn("COUNT", col("id")), "count"],
        ],
        group: ["status"],
        raw: true,
      }),
    ]);

    const orderTrendRawMap = {};
    ordersInLast7Days.forEach((ord) => {
      const dateStr = new Date(ord.createdAt).toISOString().split("T")[0];
      if (!orderTrendRawMap[dateStr]) {
        orderTrendRawMap[dateStr] = { count: 0, revenue: 0 };
      }
      orderTrendRawMap[dateStr].count += 1;
      orderTrendRawMap[dateStr].revenue += Number(ord.total) || 0;
    });

    const orderTrend = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const dateStr = d.toISOString().split("T")[0];
      const dayLabel = d.toLocaleDateString("en-US", { weekday: "short" });

      const match = orderTrendRawMap[dateStr];
      orderTrend.push({
        date: dateStr,
        label: dayLabel,
        count: match ? match.count : 0,
        revenue: match ? Number(match.revenue.toFixed(2)) : 0,
      });
    }

    const statusDistribution = {
      pending: 0,
      accepted: 0,
      preparing: 0,
      ready: 0,
      served: 0,
      out_for_delivery: 0,
      delivered: 0,
      completed: 0,
      cancelled: 0,
    };
    statusGroups.forEach((row) => {
      const key = String(row.status || "").trim().toLowerCase();
      if (key && statusDistribution[key] !== undefined) {
        statusDistribution[key] += Number(row.count) || 0;
      }
    });

    res.json({
      orders: ordersCount,
      users: usersCount,
      tables: tablesCount,
      categories: categoriesCount,
      menuItems: menuItemsCount,
      orderTrend,
      statusDistribution,
    });
  } catch (error) {
    next(error);
  }
});

export default router;
