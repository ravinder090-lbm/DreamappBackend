import { Sequelize } from "sequelize";
import dotenv from "dotenv";

dotenv.config();

import pg from "pg";
import dns from "node:dns";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

console.log("PG Loaded:", !!pg);

dns.setDefaultResultOrder("ipv4first");

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const LOCAL_DB_DIR = path.resolve(__dirname, "../../.local-db");

// On Vercel (serverless), each function instance creates new DB connections.
// Use the transaction-mode pooler URL (port 6543 on Supabase) if available,
// which supports unlimited connections in transaction mode.
// Fall back to the session-mode URL (port 5432) for local dev.
const databaseUrlRaw =
  process.env.DATABASE_URL_TRANSACTION || process.env.DATABASE_URL;

if (!databaseUrlRaw) {
  throw new Error("DATABASE_URL or DATABASE_URL_TRANSACTION must be set.");
}

const isVercel = Boolean(process.env.VERCEL);
// Keep the pooler URL on serverless (Vercel) to avoid exhausting PostgreSQL max_connections.
// On persistent/local servers, use the direct Neon endpoint to avoid DNS ENOTFOUND issues with -pooler.
const databaseUrl = isVercel
  ? databaseUrlRaw
  : databaseUrlRaw.replace("-pooler.", ".");
const parsedDbUrl = new URL(databaseUrl);
const dbHostname = parsedDbUrl.hostname.toLowerCase();
const dbPort = Number(parsedDbUrl.port) || 5432;
const dbName = parsedDbUrl.pathname.replace(/^\//, "") || "dreamapp";
const isLocalDb =
  dbHostname === "localhost" || dbHostname === "127.0.0.1" || dbHostname === "::1";
const useSsl =
  process.env.DB_SSL === "true" ||
  (!isLocalDb &&
    process.env.DB_SSL !== "false" &&
    parsedDbUrl.searchParams.get("sslmode") !== "disable");

const dialectOptions = {
  keepAlive: true,
  statement_timeout: 30000,
};

if (useSsl) {
  dialectOptions.ssl = {
    require: true,
    // Set DB_SSL_REJECT_UNAUTHORIZED=true when CA certs are installed in production
    rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED === "true",
  };
}

export const sequelize = new Sequelize(databaseUrl, {
  dialect: "postgres",
  logging: false,
  dialectOptions,
  pool: {
    max: isVercel ? 2 : 10,
    min: isVercel ? 0 : isLocalDb ? 1 : 2,
    acquire: 30000,
    idle: isVercel ? 10000 : 300000,
    evict: isVercel ? 10000 : 60000,
  },
  query: {
    raw: false,
  },
});

export async function connectDB() {
  try {
    if (
      !process.env.VERCEL &&
      isLocalDb &&
      dbPort === 5433 &&
      fs.existsSync(path.join(LOCAL_DB_DIR, "PG_VERSION"))
    ) {
      const { ensureLocalDb } = await import("../../scripts/local-db.js");
      await ensureLocalDb({ port: dbPort, dbName });
    }

    await sequelize.authenticate();
    console.log("PostgreSQL connected successfully.");

    // Dynamically import models to resolve ESM circular dependency TDZ
    await import("../models/SuperAdmin.js");
    await import("../models/SubscriptionPlan.js");
    await import("../models/SubAdmin.js");
    await import("../models/User.js");
    await import("../models/Category.js");
    await import("../models/MenuItem.js");
    await import("../models/Banner.js");
    await import("../models/Table.js");
    await import("../models/Order.js");
    await import("../models/Booking.js");
    await import("../models/Task.js");
    await import("../models/DeliveryAgent.js");
    await import("../models/Lead.js");

    if (isLocalDb || process.env.DB_SYNC === "true") {
      await sequelize.sync();
    }
    await sequelize.query('ALTER TABLE "Tables" ADD COLUMN IF NOT EXISTS "tableType" VARCHAR(255) DEFAULT \'table\';').catch(() => {});
    await sequelize.query('ALTER TABLE "SuperAdmins" ADD COLUMN IF NOT EXISTS "enabledMenuThemes" JSONB DEFAULT \'["default", "modern", "dark", "list", "elegant", "lapinoz", "food-app", "custom"]\'::jsonb;').catch(() => {});
    await sequelize.query('ALTER TABLE "SubAdmins" ADD COLUMN IF NOT EXISTS "shortCode" VARCHAR(16);').catch(() => {});
    await sequelize.query('CREATE UNIQUE INDEX IF NOT EXISTS "idx_subadmins_short_code" ON "SubAdmins" ("shortCode") WHERE "shortCode" IS NOT NULL;').catch(() => {});
    // Backfill shortCode for any existing SubAdmin rows missing one
    try {
      const { SubAdmin } = await import("../models/SubAdmin.js");
      const { generateUniqueShortCode } = await import("./shortCode.js");
      const { Op } = await import("sequelize");
      const missingCodes = await SubAdmin.findAll({
        where: { [Op.or]: [{ shortCode: null }, { shortCode: "" }] },
        attributes: ["id"],
      });
      for (const sa of missingCodes) {
        const code = await generateUniqueShortCode(SubAdmin);
        await SubAdmin.update({ shortCode: code }, { where: { id: sa.id } });
      }
      if (missingCodes.length > 0) {
        console.log(`Backfilled shortCode for ${missingCodes.length} restaurant(s).`);
      }
    } catch (err) {
      console.warn("shortCode backfill skipped:", err.message);
    }
    // Performance indexes (safe IF NOT EXISTS)
    await sequelize.query('CREATE INDEX IF NOT EXISTS "idx_bookings_subadmin_date" ON "Bookings" ("subAdminId", "date");').catch(() => {});
    await sequelize.query('CREATE INDEX IF NOT EXISTS "idx_bookings_customer_phone" ON "Bookings" ("customerPhone");').catch(() => {});
    await sequelize.query('CREATE INDEX IF NOT EXISTS "idx_orders_table_id" ON "Orders" ("tableId");').catch(() => {});
    await sequelize.query('CREATE INDEX IF NOT EXISTS "idx_orders_delivery_agent_id" ON "Orders" ("deliveryAgentId");').catch(() => {});
    await sequelize.query('CREATE INDEX IF NOT EXISTS "idx_delivery_agents_phone" ON "DeliveryAgents" ("phone");').catch(() => {});
    console.log("Database connected & models ready.");

    if (!isLocalDb && !isVercel) {
      // Keep database connection and compute alive to prevent Neon cold-start delays
      const heartbeatTimer = setInterval(async () => {
        try {
          await sequelize.query('SELECT 1;');
        } catch (err) {
          // Silent catch for background heartbeat
        }
      }, 150000); // Every 2.5 minutes
      if (heartbeatTimer.unref) heartbeatTimer.unref();
    }
  } catch (error) {
    console.error("Unable to connect to the database:", error);
    throw error;
  }
}
