import "dotenv/config";
import cors from "cors";
import express from "express";
import jwt from "jsonwebtoken";
import { connectDB } from "./lib/db.js";
import { seedSuperAdmin } from "./lib/seedSuperAdmin.js";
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

const allowedCorsOrigins = process.env.CORS_ORIGINS
  ? process.env.CORS_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean)
  : null;
const isOriginAllowed = (origin) => {
  if (!origin || !allowedCorsOrigins || allowedCorsOrigins.length === 0) return true;
  return allowedCorsOrigins.includes(origin);
};

const socketCors = {
  origin: allowedCorsOrigins || "*",
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]
};
const createNoopIo = () => ({
  on: () => {},
  to: () => ({ emit: () => {} }),
  emit: () => {}
});

let httpServer = null;
let io = createNoopIo();

if (!isVercel) {
  // Use a variable so Vercel's static file tracer does NOT bundle socket.io
  const socketLib = "socket" + ".io";
  const { Server } = await import(socketLib);
  httpServer = createServer(app);
  io = new Server(httpServer, {
    maxHttpBufferSize: 1e8, // 100 MB
    transports: ["polling", "websocket"],
    cors: {
      origin: (origin, callback) => callback(null, isOriginAllowed(origin)),
      methods: socketCors.methods,
      credentials: true
    },
    pingTimeout: 60000,
    pingInterval: 25000,
    allowEIO3: true
  });

  io.on("connection", (socket) => {
    console.log(`[Socket.io] Connected: ${socket.id} from ${socket.handshake.address}`);

    socket.on("join", (roomId) => {
      if (!roomId) return;
      const idStr = String(roomId).trim();
      // Disallow joining privileged admin:* rooms through the unauthenticated join event
      if (!idStr || idStr.startsWith("admin:") || idStr.length > 100) return;
      socket.join(idStr);
      console.log(`[Socket.io] Socket ${socket.id} joined room: ${idStr}`);
    });

    socket.on("join_admin", (payload) => {
      const token = typeof payload === "string" ? payload : payload?.token;
      if (!token) return;
      try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        if (decoded && (decoded.role === "subadmin" || decoded.role === "superadmin") && decoded.id) {
          const adminRoom = `admin:${decoded.id}`;
          socket.join(adminRoom);
          socket.join(String(decoded.id));
          console.log(`[Socket.io] Socket ${socket.id} joined admin room: ${adminRoom}`);
        }
      } catch (err) {
        // Invalid token — do not join admin room
      }
    });

    socket.on("ping_server", (data, callback) => {
      if (typeof callback === "function") {
        callback({ status: "ok", timestamp: Date.now() });
      }
    });

    socket.on("disconnect", (reason) => {
      console.log(`[Socket.io] Disconnected: ${socket.id} (reason: ${reason})`);
    });
  });
}

whatsappManager.setIo(io);

app.use((req, res, next) => {
  req.io = io;
  next();
});

app.use(cors({
  origin: function (origin, callback) {
    callback(null, isOriginAllowed(origin));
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
    "X-Api-Version"
  ],
  credentials: true,
  optionsSuccessStatus: 200
}));

app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ limit: "10mb", extended: true }));
app.use("/uploads", express.static(path.join(process.cwd(), "public", "uploads")));

app.get("/api/health", (req, res) => {
  res.json({ status: "ok", message: "MERN API is running" });
});

app.use("/api/auth", authRoutes);
app.use("/api/public", publicRoutes);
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
  console.error("API Error caught by middleware:", error);
  const statusCode = error.name === "ValidationError" ? 400 : 500;
  const message =
    error.code === 11000 ? "A record with this value already exists" : error.message;

  res.status(statusCode).json({ message });
});

connectDB()
  .then(seedSuperAdmin)
  .then(() => {
    if (httpServer) {
      httpServer.listen(port, "0.0.0.0", () => {
        console.log(`Server listening on http://localhost:${port}`);
      });
    } else {
      app.listen(port, "0.0.0.0", () => {
        console.log(`Server listening on http://localhost:${port}`);
      });
    }
    whatsappManager.initializeAll().catch((err) => {
      console.error("Error restoring WhatsApp sessions:", err);
    });
  })
  .catch((error) => {
    console.error("Failed to start server:", error.message);
    process.exit(1);
  });

export default app;
