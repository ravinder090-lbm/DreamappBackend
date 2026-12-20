import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_DIR = path.resolve(__dirname, "..");
const DATA_DIR = path.join(SERVER_DIR, ".local-db");
const LOG_FILE = path.join(SERVER_DIR, "local-db.log");
const DEFAULT_PORT = 5433;
const DEFAULT_DB = "dreamapp";

/**
 * Locate the directory containing PostgreSQL CLI binaries (pg_ctl, initdb, createdb).
 */
function findPgBinDir() {
  const candidates = [];

  if (process.env.PG_BIN_DIR) {
    candidates.push(process.env.PG_BIN_DIR);
  }

  if (process.platform === "win32") {
    const programFiles = [
      process.env.ProgramFiles || "C:\\Program Files",
      process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
    ];
    for (const base of programFiles) {
      const pgRoot = path.join(base, "PostgreSQL");
      if (!fs.existsSync(pgRoot)) continue;
      const versions = fs
        .readdirSync(pgRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort((a, b) => Number(b) - Number(a));
      for (const ver of versions) {
        candidates.push(path.join(pgRoot, ver, "bin"));
      }
    }
  }

  const exe = process.platform === "win32" ? "pg_ctl.exe" : "pg_ctl";
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, exe))) {
      return dir;
    }
  }
  return "";
}

function pgBin(name) {
  const binDir = findPgBinDir();
  const suffix = process.platform === "win32" ? ".exe" : "";
  return binDir ? path.join(binDir, `${name}${suffix}`) : name;
}

function isPortOpen(host, port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    const done = (result) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
    socket.connect(port, host);
  });
}

function configureLocalCluster(port) {
  const confPath = path.join(DATA_DIR, "postgresql.conf");
  if (!fs.existsSync(confPath)) return;

  let conf = fs.readFileSync(confPath, "utf8");
  conf = conf
    .replace(/^#?listen_addresses\s*=.*$/m, "listen_addresses = '127.0.0.1'")
    .replace(/^#?port\s*=.*$/m, `port = ${port}`);
  fs.writeFileSync(confPath, conf, "utf8");
}

function initCluster(port = DEFAULT_PORT) {
  if (fs.existsSync(path.join(DATA_DIR, "PG_VERSION"))) {
    return;
  }
  console.log(`[local-db] Initializing PostgreSQL cluster in ${DATA_DIR}...`);
  execFileSync(
    pgBin("initdb"),
    ["-D", DATA_DIR, "-U", "postgres", "-A", "trust", "-E", "UTF8", "--no-locale"],
    { stdio: "inherit" }
  );
  configureLocalCluster(port);
}

function ensureDatabaseExists(port = DEFAULT_PORT, dbName = DEFAULT_DB) {
  if (!/^[a-zA-Z0-9_]+$/.test(dbName)) {
    throw new Error(`Invalid local database name: ${dbName}`);
  }
  const result = execFileSync(
    pgBin("psql"),
    ["-h", "127.0.0.1", "-p", String(port), "-U", "postgres", "-d", "postgres", "-tAc", `SELECT 1 FROM pg_database WHERE datname='${dbName}'`],
    { encoding: "utf8" }
  ).trim();

  if (result !== "1") {
    console.log(`[local-db] Creating database "${dbName}"...`);
    execFileSync(
      pgBin("createdb"),
      ["-h", "127.0.0.1", "-p", String(port), "-U", "postgres", dbName],
      { stdio: "inherit" }
    );
  }
}

/**
 * Ensure the project-local PostgreSQL cluster is initialized, running, and has the target database.
 */
export async function ensureLocalDb({ port = DEFAULT_PORT, dbName = DEFAULT_DB } = {}) {
  initCluster(port);

  const running = await isPortOpen("127.0.0.1", port);
  if (!running) {
    console.log(`[local-db] Starting PostgreSQL on 127.0.0.1:${port}...`);
    execFileSync(
      pgBin("pg_ctl"),
      ["-D", DATA_DIR, "-l", LOG_FILE, "start"],
      { stdio: "inherit" }
    );
  }

  ensureDatabaseExists(port, dbName);
}

export function stopLocalDb() {
  if (!fs.existsSync(path.join(DATA_DIR, "PG_VERSION"))) {
    console.log("[local-db] Local database cluster is not initialized.");
    return;
  }
  execFileSync(pgBin("pg_ctl"), ["-D", DATA_DIR, "stop", "-m", "fast"], {
    stdio: "inherit",
  });
}

export function statusLocalDb() {
  if (!fs.existsSync(path.join(DATA_DIR, "PG_VERSION"))) {
    console.log("[local-db] Local database cluster is not initialized.");
    return;
  }
  try {
    execFileSync(pgBin("pg_ctl"), ["-D", DATA_DIR, "status"], {
      stdio: "inherit",
    });
  } catch (err) {
    process.exitCode = err.status || 1;
  }
}

const isCli =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isCli) {
  const action = process.argv[2] || "ensure";
  if (action === "ensure" || action === "start") {
    await ensureLocalDb();
  } else if (action === "stop") {
    stopLocalDb();
  } else if (action === "status") {
    statusLocalDb();
  } else if (action === "init") {
    initCluster(DEFAULT_PORT);
  } else {
    console.error(`Unknown action: ${action}`);
    process.exit(1);
  }
}
