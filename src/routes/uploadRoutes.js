import { Router } from "express";
import multer from "multer";
import { Readable } from "stream";
import { requireAuth } from "../middleware/auth.js";
import { uploadToB2, getFileStreamFromB2 } from "../lib/b2Storage.js";

const router = Router();

// Stream private B2 files to client (Unauthenticated GET)
router.get("/file/*", async (req, res, next) => {
  try {
    const key = req.params[0];
    if (!key) {
      return res.status(400).json({ message: "File key required" });
    }

    const { stream, contentType, contentLength } = await getFileStreamFromB2(key);

    const ext = key.split(".").pop()?.toLowerCase();
    const audioMimeMap = {
      mp3: "audio/mpeg",
      wav: "audio/wav",
      ogg: "audio/ogg",
      m4a: "audio/mp4",
      aac: "audio/aac",
      webm: "audio/webm",
    };
    const resolvedType =
      contentType && contentType !== "application/octet-stream" && contentType !== "b2/x-auto"
        ? contentType
        : audioMimeMap[ext] || contentType || "application/octet-stream";

    res.setHeader("Content-Type", resolvedType);
    res.setHeader("Accept-Ranges", "bytes");
    if (contentLength) {
      res.setHeader("Content-Length", contentLength);
    }
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");

    if (stream.pipe) {
      stream.pipe(res);
    } else if (stream && typeof stream.getReader === "function") {
      Readable.fromWeb(stream).pipe(res);
    } else {
      const bytes = await stream.transformToByteArray();
      res.send(Buffer.from(bytes));
    }
  } catch (error) {
    console.error("Error streaming B2 file:", error.message);
    if (error.message.includes("credentials missing")) {
      return res.status(500).json({ message: "Server misconfiguration: Backblaze B2 credentials missing in environment variables." });
    }
    res.status(404).json({ message: "File not found" });
  }
});

// Configure multer memory storage
const storage = multer.memoryStorage();
const MAX_IMAGE_SIZE_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_AUDIO_SIZE_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_UPLOAD_SIZE_BYTES = Math.max(MAX_IMAGE_SIZE_BYTES, MAX_AUDIO_SIZE_BYTES);

const ALLOWED_IMAGE_EXT = /\.(jpe?g|png|webp|gif)$/i;
const ALLOWED_AUDIO_EXT = /\.(mp3|wav|ogg|m4a|aac|webm)$/i;

const upload = multer({ 
  storage: storage,
  limits: { fileSize: MAX_UPLOAD_SIZE_BYTES },
  fileFilter: (req, file, cb) => {
    const mime = (file.mimetype || "").toLowerCase();
    const name = file.originalname || "";
    const isAllowedImage = /^image\/(jpeg|jpg|png|webp|gif)$/i.test(mime) || (!mime && ALLOWED_IMAGE_EXT.test(name));
    const isAllowedAudio = mime.startsWith("audio/") || ALLOWED_AUDIO_EXT.test(name);
    if (isAllowedImage || isAllowedAudio) {
      cb(null, true);
    } else {
      cb(new Error("Only JPG, PNG, WebP, GIF images and MP3, WAV, OGG, M4A, AAC, WebM audio files are allowed"));
    }
  }
});

// We only allow subadmins (and superadmins if needed, but categories/menu items are subadmin)
router.use(requireAuth(["subadmin", "superadmin"]));

router.post("/", (req, res, next) => {
  upload.single("file")(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({ message: "File too large. Maximum allowed size is 2 MB for images and audio." });
    }
    return res.status(400).json({ message: err.message || "Invalid file upload" });
  });
}, async (req, res, next) => {
  try {
    if (!req.file) {
      return res.status(400).json({ message: "No file provided" });
    }

    const mime = (req.file.mimetype || "").toLowerCase();
    const name = req.file.originalname || "";
    const isAudio = mime.startsWith("audio/") || ALLOWED_AUDIO_EXT.test(name);
    const maxBytes = isAudio ? MAX_AUDIO_SIZE_BYTES : MAX_IMAGE_SIZE_BYTES;
    if (req.file.size > maxBytes) {
      return res.status(413).json({
        message: `${isAudio ? "Audio" : "Image"} file must be 2 MB or smaller.`
      });
    }

    try {
      const publicUrl = await uploadToB2(req.file.buffer, req.file.originalname, req.file.mimetype);
      return res.status(201).json({ url: publicUrl });
    } catch (b2Error) {
      console.warn("Backblaze B2 upload error:", b2Error.message);
      const maxFallbackBytes = 1024 * 1024; // 1 MB cap to prevent DB bloat
      if (req.file.buffer.length > maxFallbackBytes) {
        return res.status(503).json({
          message: "Cloud storage unavailable and file exceeds 1 MB fallback limit. Please upload a smaller image or retry later."
        });
      }
      const base64Data = `data:${req.file.mimetype};base64,${req.file.buffer.toString("base64")}`;
      return res.status(201).json({ url: base64Data });
    }
  } catch (error) {
    next(error);
  }
});

export default router;

