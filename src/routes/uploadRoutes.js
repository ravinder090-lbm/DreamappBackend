import { Router } from "express";
import multer from "multer";
import { Readable } from "stream";
import { requireAuth } from "../middleware/auth.js";
import { uploadToB2, getFileStreamFromB2 } from "../lib/b2Storage.js";

const router = Router();

const SAFE_IMAGE_MIMES = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp", "image/gif"]);
const SAFE_AUDIO_MIMES = new Set([
  "audio/mpeg",
  "audio/mp3",
  "audio/wav",
  "audio/x-wav",
  "audio/ogg",
  "audio/mp4",
  "audio/x-m4a",
  "audio/aac",
  "audio/webm",
]);
const ALLOWED_EXT_MIME_MAP = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  webm: "audio/webm",
};

// Stream private B2 files to client (Unauthenticated GET for public menu images/tones)
router.get("/file/*", async (req, res) => {
  try {
    const key = String(req.params[0] || "").replace(/^\/+/, "");
    if (
      !key ||
      !key.startsWith("uploads/") ||
      key.includes("..") ||
      key.includes("?") ||
      key.includes("#") ||
      key.includes("\\")
    ) {
      return res.status(400).json({ message: "Invalid file key" });
    }

    const { stream, contentType, contentLength } = await getFileStreamFromB2(key);

    const ext = key.split(".").pop()?.toLowerCase() || "";
    const safeMime = ALLOWED_EXT_MIME_MAP[ext];
    const incomingMime = String(contentType || "").toLowerCase().split(";")[0].trim();
    const resolvedType =
      SAFE_IMAGE_MIMES.has(incomingMime) || SAFE_AUDIO_MIMES.has(incomingMime)
        ? incomingMime
        : safeMime || "application/octet-stream";

    res.setHeader("Content-Type", resolvedType);
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (resolvedType === "application/octet-stream") {
      res.setHeader("Content-Disposition", "attachment");
    }
    res.setHeader("Accept-Ranges", "bytes");
    if (contentLength) {
      res.setHeader("Content-Length", contentLength);
    }
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");

    const onStreamError = (err) => {
      console.error("B2 stream error:", err.message);
      if (!res.headersSent) {
        res.status(502).json({ message: "Error reading file stream" });
      } else {
        res.destroy(err);
      }
    };

    if (stream?.pipe) {
      stream.on("error", onStreamError);
      stream.pipe(res);
    } else if (stream && typeof stream.getReader === "function") {
      const nodeStream = Readable.fromWeb(stream);
      nodeStream.on("error", onStreamError);
      nodeStream.pipe(res);
    } else if (stream?.transformToByteArray) {
      const bytes = await stream.transformToByteArray();
      res.send(Buffer.from(bytes));
    } else {
      res.status(502).json({ message: "Invalid file stream" });
    }
  } catch (error) {
    console.error("Error streaming B2 file:", error.message);
    if (error.message.includes("credentials missing")) {
      return res.status(500).json({ message: "Server misconfiguration: Backblaze B2 credentials missing." });
    }
    if (error.message.includes("Invalid file key")) {
      return res.status(400).json({ message: "Invalid file key" });
    }
    res.status(404).json({ message: "File not found" });
  }
});

// Configure multer memory storage
const storage = multer.memoryStorage();
const MAX_IMAGE_SIZE_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_AUDIO_SIZE_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_UPLOAD_SIZE_BYTES = Math.max(MAX_IMAGE_SIZE_BYTES, MAX_AUDIO_SIZE_BYTES);

function getSafeUploadMime(file) {
  const mime = String(file?.mimetype || "").toLowerCase().split(";")[0].trim();
  const ext = String(file?.originalname || "").split(".").pop()?.toLowerCase() || "";
  const isImageExt = ["jpg", "jpeg", "png", "webp", "gif"].includes(ext);
  const isAudioExt = ["mp3", "wav", "ogg", "m4a", "aac", "webm"].includes(ext);

  // Require BOTH an allowed extension AND a compatible MIME type (never allow text/html, image/svg+xml, etc.)
  if (isImageExt && SAFE_IMAGE_MIMES.has(mime)) return ALLOWED_EXT_MIME_MAP[ext];
  if (isAudioExt && SAFE_AUDIO_MIMES.has(mime)) return ALLOWED_EXT_MIME_MAP[ext];
  // Some browsers send application/octet-stream for valid audio/image files with known extensions
  if ((isImageExt || isAudioExt) && (!mime || mime === "application/octet-stream")) {
    return ALLOWED_EXT_MIME_MAP[ext];
  }
  return null;
}

const upload = multer({
  storage,
  limits: { fileSize: MAX_UPLOAD_SIZE_BYTES },
  fileFilter: (req, file, cb) => {
    const safeMime = getSafeUploadMime(file);
    if (safeMime) {
      cb(null, true);
    } else {
      cb(new Error("Only JPG, PNG, WebP, GIF images and MP3, WAV, OGG, M4A, AAC, WebM audio files are allowed"));
    }
  },
});

router.use(requireAuth(["subadmin", "superadmin"]));

router.post(
  "/",
  (req, res, next) => {
    upload.single("file")(req, res, (err) => {
      if (!err) return next();
      if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
        return res.status(413).json({ message: "File too large. Maximum allowed size is 2 MB for images and audio." });
      }
      return res.status(400).json({ message: err.message || "Invalid file upload" });
    });
  },
  async (req, res, next) => {
    try {
      if (!req.file) {
        return res.status(400).json({ message: "No file provided" });
      }

      const safeMime = getSafeUploadMime(req.file);
      if (!safeMime) {
        return res.status(400).json({ message: "Unsupported or unsafe file type" });
      }

      const isAudio = safeMime.startsWith("audio/");
      const maxBytes = isAudio ? MAX_AUDIO_SIZE_BYTES : MAX_IMAGE_SIZE_BYTES;
      if (req.file.size > maxBytes) {
        return res.status(413).json({
          message: `${isAudio ? "Audio" : "Image"} file must be 2 MB or smaller.`,
        });
      }

      try {
        const publicUrl = await uploadToB2(req.file.buffer, req.file.originalname, safeMime);
        return res.status(201).json({ url: publicUrl });
      } catch (b2Error) {
        console.warn("Backblaze B2 upload error:", b2Error.message);
        const maxFallbackBytes = 1024 * 1024; // 1 MB cap to prevent DB bloat
        if (req.file.buffer.length > maxFallbackBytes) {
          return res.status(503).json({
            message: "Cloud storage unavailable and file exceeds 1 MB fallback limit. Please upload a smaller image or retry later.",
          });
        }
        const base64Data = `data:${safeMime};base64,${req.file.buffer.toString("base64")}`;
        return res.status(201).json({ url: base64Data });
      }
    } catch (error) {
      return next(error);
    }
  }
);

export default router;
