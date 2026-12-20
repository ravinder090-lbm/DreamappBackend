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

// Use direct Neon endpoint to avoid DNS ENOTFOUND issues and pooler cold-start latency
const databaseUrl = databaseUrlRaw.replace("-pooler.", ".");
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
  // Disable prepared statements — required for PgBouncer transaction mode
  statement_timeout: 30000,
};

if (useSsl) {
  dialectOptions.ssl = {
    require: true,
    rejectUnauthorized: false,
  };
}

export const sequelize = new Sequelize(databaseUrl, {
  dialect: "postgres",
  logging: false,
  dialectOptions,
  pool: {
    max: 10,
    min: isLocalDb ? 1 : 2,
    acquire: 30000,
    idle: 300000,
    evict: 60000,
  },
  // Disable prepared statements for PgBouncer transaction mode compatibility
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
    console.log("Database connected & models ready.");

    if (!isLocalDb) {
      // Keep database connection and compute alive to prevent Neon cold-start delays
      setInterval(async () => {
        try {
          await sequelize.query('SELECT 1;');
        } catch (err) {
          // Silent catch for background heartbeat
        }
      }, 150000); // Every 2.5 minutes
    }
  } catch (error) {
    console.error("Unable to connect to the database:", error);
    throw error;
  }
}
