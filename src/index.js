import "dotenv/config";
import cors from "cors";
import express from "express";
import jwt from "jsonwebtoken";
import { connectDB, sequelize } from "./lib/db.js";
import { seedSuperAdmin } from "./lib/seedSuperAdmin.js";
import { securityHeaders, createRateLimiter } from "./lib/security.js";
import authRoutes from "./routes/authRoutes.js";
import catalogRoutes from "./routes/catalogRoutes.js";
import orderRoutes from "./routes/orderRoutes.js";
import publicRoutes from "./routes/publicRoutes.js";
import subAdminRoutes from "./routes/subAdminRoutes.js";
import tableRoutes from "./routes/tableRoutes.js";
import uploadRoutes from "./routes/uploadRoutes.js";
import userRoutes from "./routes/userRoutes.js";
import dashboardRoutes from "./routes/dashboardRoutes.js";
import deliveryAgentRoutes from "./routes/deliveryAgentRoutes.js";
import webhookRoutes from "./routes/webhookRoutes.js";
import whatsappRoutes from "./routes/whatsappRoutes.js";
import subscriptionRoutes from "./routes/subscriptionRoutes.js";
import bookingRoutes from "./routes/bookingRoutes.js";
import { whatsappManager } from "./lib/whatsappManager.js";
import path from "path";
import { createServer } from "http";

const app = express();
const port = process.env.PORT || 5000;
const isVercel = Boolean(process.env.VERCEL);
const isProduction = process.env.NODE_ENV === "production";

app.set("trust proxy", 1);

if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 16 || process.env.JWT_SECRET === "change-this-secret-key") {
  if (isProduction) {
    console.error("FATAL: JWT_SECRET must be set to a strong random secret (16+ chars) in production.");
    if (!isVercel) process.exit(1);
  } else {
    console.warn("WARNING: JWT_SECRET is missing or weak. Set a strong secret before deploying to production.");
  }
}

const configuredOrigins = (process.env.CORS_ORIGINS || process.env.CLIENT_URL || "")
  .split(",")
  .map((s) => s.trim().replace(/\/$/, ""))
  .filter(Boolean);

const allowedCorsOrigins = configuredOrigins.length > 0 ? configuredOrigins : null;
const isOriginAllowed = (origin) => {
  if (!origin) return true;
  const cleanOrigin = String(origin).replace(/\/$/, "");
  if (!allowedCorsOrigins) {
    // In dev without CORS_ORIGINS, allow localhost/LAN; in prod warn and restrict if missing
    if (!isProduction) return true;
    return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(cleanOrigin);
  }
  return allowedCorsOrigins.includes(cleanOrigin);
};

const socketCors = {
  origin: allowedCorsOrigins || (isProduction ? false : "*"),
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
};
const createNoopIo = () => ({
  on: () => {},
  to: () => ({ emit: () => {} }),
  emit: () => {},
});

let httpServer = null;
let io = createNoopIo();

if (!isVercel) {
  // Use a variable so Vercel's static file tracer does NOT bundle socket.io
  const socketLib = "socket" + ".io";
  const { Server } = await import(socketLib);
  httpServer = createServer(app);
  io = new Server(httpServer, {
    maxHttpBufferSize: 1e6, // 1 MB
    transports: ["polling", "websocket"],
    cors: {
      origin: (origin, callback) => callback(null, isOriginAllowed(origin)),
      methods: socketCors.methods,
      credentials: true,
    },
    pingTimeout: 60000,
    pingInterval: 25000,
    allowEIO3: false,
  });

  io.on("connection", (socket) => {
    if (!isProduction) {
      console.log(`[Socket.io] Connected: ${socket.id} from ${socket.handshake.address}`);
    }

    socket.on("join", (roomId) => {
      if (!roomId) return;
      const idStr = String(roomId).trim();
      // Block joining privileged rooms through the unauthenticated join event
      if (
        !idStr ||
        idStr.length > 100 ||
        idStr.startsWith("admin:") ||
        idStr.startsWith("delivery:") ||
        idStr.startsWith("waiter:")
      ) {
        return;
      }
      socket.join(idStr);
    });

    socket.on("leave", (roomId) => {
      if (!roomId) return;
      const idStr = String(roomId).trim();
      if (!idStr || idStr.startsWith("admin:") || idStr.startsWith("delivery:") || idStr.startsWith("waiter:")) {
        return;
      }
      socket.leave(idStr);
    });

    socket.on("leave_admin", () => {
      for (const room of socket.rooms) {
        if (typeof room === "string" && room.startsWith("admin:")) {
          socket.leave(room);
        }
      }
    });

    socket.on("leave_delivery", () => {
      for (const room of socket.rooms) {
        if (typeof room === "string" && room.startsWith("delivery:")) {
          socket.leave(room);
        }
      }
    });

    socket.on("join_admin", (payload) => {
      const token = typeof payload === "string" ? payload : payload?.token;
      if (!token) return;
      try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        if (decoded && (decoded.role === "subadmin" || decoded.role === "superadmin") && decoded.id) {
          // Leave any previously joined admin rooms so one socket never receives events from two restaurants
          for (const room of socket.rooms) {
            if (typeof room === "string" && room.startsWith("admin:")) {
              socket.leave(room);
            }
          }
          socket.join(`admin:${decoded.id}`);
        }
      } catch (err) {
        // Invalid token — do not join admin room
      }
    });

    socket.on("join_delivery", (payload) => {
      const token = typeof payload === "string" ? payload : payload?.token;
      if (!token) return;
      try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        if (decoded && decoded.role === "delivery_agent" && decoded.id) {
          for (const room of socket.rooms) {
            if (typeof room === "string" && room.startsWith("delivery:")) {
              socket.leave(room);
            }
          }
          socket.join(`delivery:${decoded.id}`);
        }
      } catch (err) {
        // Invalid token — do not join delivery room
      }
    });

    socket.on("ping_server", (data, callback) => {
      if (typeof callback === "function") {
        callback({ status: "ok", timestamp: Date.now() });
      }
    });

    socket.on("disconnect", (reason) => {
      if (!isProduction) {
        console.log(`[Socket.io] Disconnected: ${socket.id} (reason: ${reason})`);
      }
    });
  });
}

whatsappManager.setIo(io);

app.use(securityHeaders());
app.use((req, res, next) => {
  req.io = io;
  next();
});

app.use(cors({
  origin: function (origin, callback) {
    if (isOriginAllowed(origin)) {
      return callback(null, true);
    }
    return callback(null, false);
  },
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: [
    "Origin",
    "X-Requested-With",
    "Content-Type",
    "Accept",
    "Authorization",
    "X-CSRF-Token",
    "Accept-Version",
    "Content-Length",
    "Content-MD5",
    "Date",
    "X-Api-Version",
  ],
  credentials: true,
  optionsSuccessStatus: 200,
}));

app.use(express.json({
  limit: "2mb",
  verify: (req, res, buf) => {
    if (req.originalUrl && req.originalUrl.startsWith("/api/webhook")) {
      req.rawBody = buf;
    }
  },
}));
app.use(express.urlencoded({ limit: "2mb", extended: true }));
app.use("/uploads", express.static(path.join(process.cwd(), "public", "uploads"), {
  dotfiles: "deny",
  index: false,
}));

let dbInitPromise = null;
function ensureDbReady() {
  if (!dbInitPromise) {
    dbInitPromise = connectDB()
      .then(seedSuperAdmin)
      .catch((err) => {
        dbInitPromise = null;
        throw err;
      });
  }
  return dbInitPromise;
}

if (isVercel) {
  app.use(async (req, res, next) => {
    try {
      await ensureDbReady();
      next();
    } catch (err) {
      next(err);
    }
  });
}

const authLimiter = createRateLimiter({ windowMs: 60_000, max: 60, keyPrefix: "auth" });
const publicLimiter = createRateLimiter({ windowMs: 60_000, max: 240, keyPrefix: "pub" });

app.get("/api/health", async (req, res) => {
  try {
    await sequelize.authenticate();
    res.json({ status: "ok", message: "DineStay PostgreSQL API is running" });
  } catch (err) {
    res.status(503).json({ status: "error", message: "Database unavailable" });
  }
});

app.use("/api/auth", authLimiter, authRoutes);
app.use("/api/public", publicLimiter, publicRoutes);
app.use("/api/subadmins", subAdminRoutes);
app.use("/api/catalog", catalogRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/tables", tableRoutes);
app.use("/api/upload", uploadRoutes);
app.use("/api/users", userRoutes);
app.use("/api/dashboard", dashboardRoutes);
app.use("/api/delivery-agents", deliveryAgentRoutes);
app.use("/api/webhook", webhookRoutes);
app.use("/api/whatsapp", whatsappRoutes);
app.use("/api/subscriptions", subscriptionRoutes);
app.use("/api/bookings", bookingRoutes);

app.use((error, req, res, next) => {
  console.error("API Error:", error.name, error.message);

  if (error.name === "SequelizeUniqueConstraintError" || error.original?.code === "23505" || error.parent?.code === "23505") {
    return res.status(409).json({ message: "A record with this value already exists" });
  }
  if (error.name === "SequelizeValidationError" || error.name === "ValidationError") {
    return res.status(400).json({ message: "Validation failed", ...(isProduction ? {} : { detail: error.message }) });
  }
  if (error.original?.code === "22P02" || error.parent?.code === "22P02") {
    return res.status(400).json({ message: "Invalid identifier or parameter format" });
  }
  if (error.type === "entity.parse.failed") {
    return res.status(400).json({ message: "Invalid JSON payload" });
  }
  if (error.type === "entity.too.large") {
    return res.status(413).json({ message: "Request payload too large" });
  }

  const statusCode = Number(error.status || error.statusCode) || 500;
  const message =
    statusCode >= 500 && isProduction
      ? "Internal server error"
      : error.message || "Internal server error";

  return res.status(statusCode).json({ message });
});

if (!isVercel) {
  ensureDbReady()
    .then(() => {
      const server = httpServer || app;
      const listener = server.listen(port, "0.0.0.0", () => {
        console.log(`Server listening on http://localhost:${port}`);
      });

      whatsappManager.initializeAll().catch((err) => {
        console.error("Error restoring WhatsApp sessions:", err.message);
      });

      const shutdown = (signal) => {
        console.log(`Received ${signal}. Shutting down gracefully...`);
        listener.close(() => {
          sequelize.close().catch(() => {}).finally(() => process.exit(0));
        });
        setTimeout(() => process.exit(1), 10000).unref();
      };
      process.on("SIGTERM", () => shutdown("SIGTERM"));
      process.on("SIGINT", () => shutdown("SIGINT"));
    })
    .catch((error) => {
      console.error("Failed to start server:", error.message);
      process.exit(1);
    });
}

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled Promise Rejection:", reason);
});

export default app;
