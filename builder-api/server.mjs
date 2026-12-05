import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { validateBuildConfig, nextBuildVersion, permissionManifestLines, createLaunchScript } from "./build-config.mjs";
import { pipeline } from "node:stream/promises";
import express from "express";
import multer from "multer";
import yauzl from "yauzl";
import { extractApkSignerFingerprint, extractKeystoreFingerprint, parseApkMetadata } from "./verification.mjs";

const app = express();
const API_DIR = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 10000);
const API_KEY = process.env.BUILD_API_KEY || "";
const DATA_DIR = process.env.BUILD_DATA_DIR || path.join(os.tmpdir(), "zuno-builder");
const UPLOAD_DIR = path.join(DATA_DIR, "uploads");
const OUTPUT_DIR = path.join(DATA_DIR, "outputs");
const VERSION_FILE = path.join(DATA_DIR, "versions.json");
const SIGNING_KEY_DIR = path.join(DATA_DIR, "signing-keys");
const SIGNING_KEYS_FILE = path.join(DATA_DIR, "signing-keys.json");
const MAX_UPLOAD_BYTES = 40 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 160 * 1024 * 1024;
const MAX_FILES = 2000;
const MAX_QUEUE = 3;
const JOB_TTL_MS = 6 * 60 * 60 * 1000;
const BUILD_TIMEOUT_MS = 25 * 60 * 1000;
const jobs = new Map();
const queue = [];
const lastVersionByPackage = new Map();
const signerByPackage = new Map();
const lastVersionNameByPackage = new Map();
const signingKeyByPackage = new Map();
let workerRunning = false;

await fsp.mkdir(UPLOAD_DIR, { recursive: true });
await fsp.mkdir(OUTPUT_DIR, { recursive: true });
await fsp.mkdir(SIGNING_KEY_DIR, { recursive: true, mode: 0o700 });
try {
  const savedVersions = JSON.parse(await fsp.readFile(VERSION_FILE, "utf8"));
  for (const [packageName, saved] of Object.entries(savedVersions)) {
    if (!safeProjectId(packageName)) continue;
    const versionCode = typeof saved === "number" ? saved : saved?.versionCode;
    if (Number.isSafeInteger(versionCode) && versionCode > 0) {
      lastVersionByPackage.set(packageName, versionCode);
    }
    if (typeof saved?.versionName === "string" && /^\d+\.\d+\.\d+$/.test(saved.versionName)) {
      lastVersionNameByPackage.set(packageName, saved.versionName);
    }
    if (typeof saved?.certificateSha256 === "string" && /^[a-f0-9]{64}$/i.test(saved.certificateSha256)) {
      signerByPackage.set(packageName, saved.certificateSha256.toLowerCase());
    }
  }
} catch (error) {
  if (error.code !== "ENOENT") console.error("Could not load persisted version counters:", error.message);
}
try {
  const savedKeys = JSON.parse(await fsp.readFile(SIGNING_KEYS_FILE, "utf8"));
  for (const [packageName, key] of Object.entries(savedKeys)) {
    if (!safeProjectId(packageName) || !/^[a-f0-9]{64}\.p12$/i.test(key?.fileName || "") ||
        typeof key?.password !== "string" || key.password.length < 32) continue;
    signingKeyByPackage.set(packageName, { fileName: key.fileName, alias: "zuno", password: key.password });
  }
} catch (error) {
  if (error.code !== "ENOENT") console.error("Could not load persisted app signing keys:", error.message);
}

app.disable("x-powered-by");
app.use((req, res, next) => {
  const origin = req.headers.origin;
  const allowed = (process.env.ALLOWED_ORIGINS || "https://mm2ultimatehub-rgb.github.io").split(",").map(v => v.trim()).filter(Boolean);
  if (!origin || allowed.includes("*") || allowed.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", allowed.includes("*") ? "*" : (origin || "*"));
  }
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization,Content-Type");
  res.setHeader("Access-Control-Max-Age", "600");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method === "OPTIONS") return res.status(204).end();
  next();
});
app.use(express.json({ limit: "32kb" }));

const upload = multer({
  dest: UPLOAD_DIR,
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 3, fields: 10, fieldSize: 8192 }
});

function authorized(req) {
  if (!API_KEY) return false;
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const a = Buffer.from(token);
  const b = Buffer.from(API_KEY);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function requireAuth(req, res, next) {
  if (!authorized(req)) return res.status(401).json({ error: "Geçersiz veya eksik Build API anahtarı." });
  next();
}

function safeProjectId(value) {
  return typeof value === "string" && /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/.test(value) && value.length <= 180;
}

function safeVersionName(value) {
  return typeof value === "string" && /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,31}$/.test(value);
}

function appendLog(job, text) {
  const secrets = [
    process.env.ZUNO_KEYSTORE_PASSWORD,
    process.env.ZUNO_KEY_PASSWORD,
    process.env.ZUNO_KEYSTORE_BASE64,
    job?.signingKey?.password
  ].filter(Boolean);
  let clean = String(text);
  for (const secret of secrets) clean = clean.split(secret).join("[redacted]");
  job.logs = (job.logs + clean).slice(-24000);
  job.updatedAt = Date.now();
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, CI: "1", ...(options.env || {}) },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let output = "";
    const add = chunk => {
      const value = chunk.toString();
      output = (output + value).slice(-24000);
      if (options.onOutput) options.onOutput(value);
    };
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5000).unref();
    }, options.timeoutMs || BUILD_TIMEOUT_MS);
    child.once("error", error => {
      clearTimeout(timer);
      reject(Object.assign(error, { output }));
    });
    child.once("close", code => {
      clearTimeout(timer);
      if (code === 0) resolve(output);
      else reject(new Error(command + " exited with code " + code + "\n" + output));
    });
  });
}

function extractZip(zipPath, destination) {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, decodeStrings: true, autoClose: true, validateEntrySizes: true, strictFileNames: true }, (openError, zip) => {
      if (openError) return reject(openError);
      let count = 0;
      let expanded = 0;
      let failed = false;
      const fail = error => {
        if (failed) return;
        failed = true;
        try { zip.close(); } catch {}
        reject(error);
      };
      zip.on("error", fail);
      zip.on("end", () => { if (!failed) resolve({ count, expanded }); });
      zip.on("entry", entry => {
        if (failed) return;
        const rawName = String(entry.fileName || "");
        const normalized = rawName.replace(/\\/g, "/");
        const parts = normalized.split("/");
        const mode = (entry.externalFileAttributes >>> 16) & 0xffff;
        const fileType = mode & 0o170000;
        if (!normalized || normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized) ||
            parts.some(part => part === "..") || fileType === 0o120000) {
          return fail(new Error("ZIP içinde güvenli olmayan yol veya symlink bulundu: " + rawName));
        }
        if (parts.some(part => part === ".git" || part === "node_modules")) {
          zip.readEntry();
          return;
        }
        if (normalized.endsWith("/")) {
          fsp.mkdir(path.join(destination, ...parts.filter(Boolean)), { recursive: true })
            .then(() => zip.readEntry()).catch(fail);
          return;
        }
        count += 1;
        expanded += Number(entry.uncompressedSize || 0);
        if (count > MAX_FILES) return fail(new Error("ZIP en fazla " + MAX_FILES + " dosya içerebilir."));
        if (expanded > MAX_EXPANDED_BYTES) return fail(new Error("ZIP açılmış boyutu 160 MB sınırını aşıyor."));
        const target = path.resolve(destination, ...parts);
        const base = path.resolve(destination) + path.sep;
        if (!target.startsWith(base)) return fail(new Error("ZIP hedef klasörünün dışına çıkmaya çalıştı."));
        fsp.mkdir(path.dirname(target), { recursive: true }).then(() => {
          zip.openReadStream(entry, (streamError, readStream) => {
            if (streamError) return fail(streamError);
            pipeline(readStream, fs.createWriteStream(target, { flags: "wx", mode: 0o600 }))
              .then(() => zip.readEntry()).catch(fail);
          });
        }).catch(fail);
      });
      zip.readEntry();
    });
  });
}

async function findProjectRoot(extracted) {
  try {
    await fsp.access(path.join(extracted, "index.html"));
    return extracted;
  } catch {}
  for (const candidateName of ["dist", "build", "www"]) {
    const candidate = path.join(extracted, candidateName);
    try {
      await fsp.access(path.join(candidate, "index.html"));
      return candidate;
    } catch {}
  }
  const entries = await fsp.readdir(extracted, { withFileTypes: true });
  const dirs = entries.filter(item => item.isDirectory() && !item.name.startsWith("."));
  const files = entries.filter(item => item.isFile());
  if (dirs.length === 1 && files.length === 0) {
    const candidate = path.join(extracted, dirs[0].name);
    try {
      await fsp.access(path.join(candidate, "index.html"));
      return candidate;
    } catch {}
    for (const candidateName of ["dist", "build", "www"]) {
      try {
        await fsp.access(path.join(candidate, candidateName, "index.html"));
        return path.join(candidate, candidateName);
      } catch {}
    }
  }
  const html = files.find(item => /\.html?$/i.test(item.name));
  if (html && !files.some(item => item.name.toLowerCase() === "index.html")) {
    await fsp.copyFile(path.join(extracted, html.name), path.join(extracted, "index.html"));
  }
  return extracted;
}

async function copyWebFiles(source, target) {
  const ignored = new Set([".git", "node_modules", "android", "ios", "dist", "build", ".DS_Store", "__MACOSX"]);
  let copied = 0;
  async function walk(from, to) {
    const entries = await fsp.readdir(from, { withFileTypes: true });
    for (const entry of entries) {
      if (ignored.has(entry.name) || entry.name === "zuno-project.json" || entry.name === "zuno-build-config.json") continue;
      const src = path.join(from, entry.name);
      const dst = path.join(to, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await fsp.mkdir(dst, { recursive: true });
        await walk(src, dst);
      } else if (entry.isFile()) {
        await fsp.mkdir(path.dirname(dst), { recursive: true });
        await fsp.copyFile(src, dst);
        copied += 1;
      }
    }
  }
  await walk(source, target);
  if (copied === 0) throw new Error("ZIP içinde derlenebilir web dosyası bulunamadı.");
  try { await fsp.access(path.join(target, "index.html")); }
  catch {
    throw new Error("Kaynak dosyalarında index.html bulunamadı. Hazır web çıktısını veya index.html içeren proje klasörünü yükle.");
  }
  return copied;
}

function signingConfigured() {
  return true;
}

async function persistSigningKeys() {
  const state = Object.fromEntries(signingKeyByPackage);
  const temp = SIGNING_KEYS_FILE + ".tmp";
  await fsp.writeFile(temp, JSON.stringify(state, null, 2), { mode: 0o600 });
  await fsp.rename(temp, SIGNING_KEYS_FILE);
}

async function ensureAppSigningKey(packageName) {
  const existing = signingKeyByPackage.get(packageName);
  if (existing) {
    const existingPath = path.join(SIGNING_KEY_DIR, existing.fileName);
    try {
      await fsp.access(existingPath);
      return { ...existing, path: existingPath };
    } catch {
      throw new Error("Bu uygulamanın daha önce oluşturulan imza anahtarı kalıcı diskte bulunamadı. Eski anahtar olmadan mevcut APK üzerine güncelleme imzalanamaz.");
    }
  }

  const fileName = crypto.createHash("sha256").update(packageName).digest("hex") + ".p12";
  const keyPath = path.join(SIGNING_KEY_DIR, fileName);
  try {
    await fsp.access(keyPath);
    throw new Error("Bu uygulamanın imza dosyası var ancak signing-keys.json kaydı eksik. Anahtarı otomatik değiştirmemek için build durduruldu; persistent disk yedeğini geri yükle.");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const password = crypto.randomBytes(32).toString("base64url");
  const alias = "zuno";
  await run("keytool", [
    "-genkeypair", "-noprompt", "-storetype", "PKCS12",
    "-keystore", keyPath,
    "-storepass:env", "ZUNO_GENERATED_KEY_PASSWORD",
    "-keypass:env", "ZUNO_GENERATED_KEY_PASSWORD",
    "-alias", alias, "-keyalg", "RSA", "-keysize", "2048",
    "-validity", "10000", "-dname", "CN=ZUNO Generated App, O=ZUNO App Builder, C=US"
  ], { cwd: DATA_DIR, env: { ZUNO_GENERATED_KEY_PASSWORD: password } });
  await fsp.chmod(keyPath, 0o600);
  const record = { fileName, alias, password };
  signingKeyByPackage.set(packageName, record);
  try {
    await persistSigningKeys();
  } catch (error) {
    signingKeyByPackage.delete(packageName);
    await fsp.rm(keyPath, { force: true }).catch(() => {});
    throw error;
  }
  return { ...record, path: keyPath };
}

async function applyPermissions(workDir, permissions) {
  const manifestPath = path.join(workDir, "android", "app", "src", "main", "AndroidManifest.xml");
  let manifest = await fsp.readFile(manifestPath, "utf8");
  const lines = permissionManifestLines(permissions);
  const missing = lines.filter(line => {
    const name = (line.match(/android:name="([^"]+)"/) || [])[1];
    return name && !manifest.includes('android:name="' + name + '"');
  });
  if (!missing.length) return;
  const application = manifest.indexOf("<application");
  if (application < 0) throw new Error("AndroidManifest.xml içinde application etiketi bulunamadı.");
  manifest = manifest.slice(0, application) + missing.join("\n    ") + "\n    " + manifest.slice(application);
  await fsp.writeFile(manifestPath, manifest, "utf8");
}

async function applyLaunchExperience(webDir, launch, appName) {
  const script = createLaunchScript(launch, appName);
  if (!script) return;
  await fsp.writeFile(path.join(webDir, "zuno-launch.js"), script, "utf8");
  const htmlPath = path.join(webDir, "index.html");
  let html = await fsp.readFile(htmlPath, "utf8");
  if (!html.includes("./zuno-launch.js")) {
    const tag = '<script src="./zuno-launch.js"></script>';
    if (/<\/body>/i.test(html)) html = html.replace(/<\/body>/i, tag + "\n</body>");
    else html += "\n" + tag;
    await fsp.writeFile(htmlPath, html, "utf8");
  }
}

async function configureGradle(workDir, profile, versionName, versionCode) {
  const gradlePath = path.join(workDir, "android", "app", "build.gradle");
  let gradle = await fsp.readFile(gradlePath, "utf8");
  if (!/versionCode\s+\d+/.test(gradle) || !/versionName\s+["'][^"']+["']/.test(gradle)) {
    throw new Error("Capacitor Android template versionCode/versionName alanları bulunamadı.");
  }
  gradle = gradle.replace(/versionCode\s+\d+/, "versionCode " + versionCode);
  gradle = gradle.replace(/versionName\s+["'][^"']+["']/, 'versionName "' + versionName + '"');

  if (profile === "release") {
    const config = [
      "signingConfigs {",
      "    zunoRelease {",
      '        storeFile file("zuno-release.keystore")',
      '        storePassword System.getenv("ZUNO_KEYSTORE_PASSWORD")',
      '        keyAlias System.getenv("ZUNO_KEY_ALIAS")',
      '        keyPassword System.getenv("ZUNO_KEY_PASSWORD")',
      "    }",
      "}"
    ].join("\n");
    if (!gradle.includes("zunoRelease")) {
      if (!/android\s*\{/.test(gradle)) throw new Error("Android Gradle yapılandırması bulunamadı.");
      gradle = gradle.replace(/android\s*\{/, match => match + "\n    " + config.replace(/\n/g, "\n    ") + "\n");
      if (!/buildTypes\s*\{\s*release\s*\{/.test(gradle)) {
        throw new Error("Release buildType Gradle yapılandırması bulunamadı.");
      }
      gradle = gradle.replace(/(buildTypes\s*\{\s*release\s*\{)/, "$1\n            signingConfig signingConfigs.zunoRelease");
    }
  }
  await fsp.writeFile(gradlePath, gradle);
}

async function buildJob(job) {
  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), "zuno-build-"));
  const extractDir = path.join(workDir, "source");
  const webDir = path.join(workDir, "www");
  try {
    job.status = "running";
    job.startedAt = Date.now();
    appendLog(job, "ZIP güvenli biçimde açılıyor...\n");
    await fsp.mkdir(extractDir, { recursive: true });
    const stats = await extractZip(job.uploadPath, extractDir);
    if (!stats.count) throw new Error("ZIP arşivi boş.");
    const projectRoot = await findProjectRoot(extractDir);
    await fsp.mkdir(webDir, { recursive: true });
    const copied = await copyWebFiles(projectRoot, webDir);
    if (job.launchAssetPath) {
      await fsp.copyFile(job.launchAssetPath, path.join(webDir, job.buildConfig.launch.asset));
    }
    await applyLaunchExperience(webDir, job.buildConfig.launch, job.appName);
    appendLog(job, copied + " web dosyası Android uygulamasına hazırlanıyor.\n");

    const packageJson = {
      name: "zuno-generated-android-app",
      version: "1.0.0",
      private: true,
      type: "module",
      dependencies: {
        "@capacitor/core": "7.4.0",
        "@capacitor/android": "7.4.0"
      },
      devDependencies: { "@capacitor/cli": "7.4.0" }
    };
    await fsp.writeFile(path.join(workDir, "package.json"), JSON.stringify(packageJson, null, 2));
    await fsp.writeFile(path.join(workDir, "capacitor.config.json"), JSON.stringify({
      appId: job.packageName,
      appName: job.appName,
      webDir: "www",
      bundledWebRuntime: false
    }, null, 2));

    appendLog(job, "Capacitor bağımlılıkları kuruluyor...\n");
    await run("npm", ["install", "--no-audit", "--no-fund"], {
      cwd: workDir, onOutput: value => appendLog(job, value)
    });
    appendLog(job, "Android projesi oluşturuluyor...\n");
    await run("npx", ["cap", "add", "android"], {
      cwd: workDir, onOutput: value => appendLog(job, value)
    });
    await run("npx", ["cap", "sync", "android"], {
      cwd: workDir, onOutput: value => appendLog(job, value)
    });
    await applyPermissions(workDir, job.buildConfig.permissions);
    if (job.iconPath) {
      const iconRes = path.join(workDir, "android", "app", "src", "main", "res");
      await run("java", ["-cp", API_DIR, "GenerateIcons", job.iconPath, iconRes], {
        cwd: workDir, onOutput: value => appendLog(job, value)
      });
      const manifestPath = path.join(workDir, "android", "app", "src", "main", "AndroidManifest.xml");
      let manifest = await fsp.readFile(manifestPath, "utf8");
      manifest = manifest.replace(/\s+android:roundIcon="[^"]*"/, "");
      await fsp.writeFile(manifestPath, manifest, "utf8");
      appendLog(job, "Özel uygulama simgesi Android yoğunluklarına göre hazırlandı.\n");
    }

    const signingKey = await ensureAppSigningKey(job.packageName);
    const keyPath = path.join(workDir, "android", "app", "zuno-release.keystore");
    await fsp.copyFile(signingKey.path, keyPath);
    await fsp.chmod(keyPath, 0o600);
    job.signingKey = signingKey;
    await configureGradle(workDir, job.profile, job.versionName, job.versionCode);

    const gradleTask = "assembleRelease";
    appendLog(job, "Uygulamaya özel Release anahtarı hazırlanıyor ve APK derleniyor...\n");
    await fsp.chmod(path.join(workDir, "android", "gradlew"), 0o755);
    await run("./gradlew", ["--no-daemon", gradleTask], {
      cwd: path.join(workDir, "android"),
      timeoutMs: BUILD_TIMEOUT_MS,
      env: {
        GRADLE_OPTS: "-Dorg.gradle.daemon=false -Dorg.gradle.jvmargs=-Xmx1536m",
        ZUNO_KEYSTORE_PASSWORD: signingKey.password,
        ZUNO_KEY_ALIAS: signingKey.alias,
        ZUNO_KEY_PASSWORD: signingKey.password
      },
      onOutput: value => appendLog(job, value)
    });

    const apkPath = path.join(workDir, "android", "app", "build", "outputs", "apk",
      job.profile, job.profile === "release" ? "app-release.apk" : "app-debug.apk");
    await fsp.access(apkPath);
    const buildTools = path.join(process.env.ANDROID_HOME || "/opt/android-sdk", "build-tools",
      process.env.ANDROID_BUILD_TOOLS_VERSION || "35.0.0");
    const aapt = path.join(buildTools, "aapt");
    const signer = path.join(buildTools, "apksigner");
    if (job.profile === "release") {
      const signerReport = await run(signer, ["verify", "--verbose", "--print-certs", apkPath], {
        cwd: workDir, onOutput: value => appendLog(job, value)
      });
      const apkCert = extractApkSignerFingerprint(signerReport);
      const keyReport = await run("keytool", ["-list", "-v", "-keystore",
        path.join(workDir, "android", "app", "zuno-release.keystore"),
        "-alias", job.signingKey.alias, "-storepass:env", "ZUNO_KEYSTORE_PASSWORD"], {
          cwd: workDir, env: { ZUNO_KEYSTORE_PASSWORD: job.signingKey.password }
        });
      const keyCert = extractKeystoreFingerprint(keyReport);
      if (!apkCert || !keyCert || apkCert !== keyCert) {
        throw new Error("Üretilen APK imza sertifikası sunucudaki release keystore ile eşleşmiyor.");
      }
      const previousSigner = signerByPackage.get(job.packageName);
      const currentSigner = apkCert;
      if (previousSigner && previousSigner !== currentSigner) {
        throw new Error("Bu package ID için önceki Release APK farklı bir sertifikayla imzalanmış. Güncelleme uyumluluğu için eski keystore kullanılmalı.");
      }
      job.certificateSha256 = currentSigner;
      appendLog(job, "Release APK sertifikası yapılandırılmış keystore ve önceki proje sürümüyle eşleşti.");
    } else {
      await run(signer, ["verify", apkPath], { cwd: workDir });
    }
    const badging = await run(aapt, ["dump", "badging", apkPath], { cwd: workDir });
    const actualMetadata = parseApkMetadata(badging);
    if (actualMetadata.packageName !== job.packageName ||
        actualMetadata.versionCode !== job.versionCode ||
        actualMetadata.versionName !== job.versionName) {
      throw new Error("APK metadata beklenen package/version değerleriyle eşleşmiyor. Beklenen " +
        job.packageName + " " + job.versionName + " (" + job.versionCode + "), alınan " +
        actualMetadata.packageName + " " + actualMetadata.versionName + " (" + actualMetadata.versionCode + ").");
    }
    appendLog(job, "Paket kimliği ve versionName/versionCode doğrulandı.\n");
    const outputPath = path.join(OUTPUT_DIR, job.id + ".apk");
    await fsp.copyFile(apkPath, outputPath);
    job.outputPath = outputPath;
    const digest = await new Promise((resolve, reject) => {
      const hash = crypto.createHash("sha256");
      const stream = fs.createReadStream(outputPath);
      stream.on("data", chunk => hash.update(chunk));
      stream.on("error", reject);
      stream.on("end", () => resolve(hash.digest("hex")));
    });
    const previousVersion = lastVersionByPackage.get(job.packageName);
    const previousVersionName = lastVersionNameByPackage.get(job.packageName);
    const previousSigner = signerByPackage.get(job.packageName);
    lastVersionByPackage.set(job.packageName, job.versionCode);
    lastVersionNameByPackage.set(job.packageName, job.versionName);
    if (job.profile === "release" && job.certificateSha256) {
      signerByPackage.set(job.packageName, job.certificateSha256);
    }
    const versionState = {};
    for (const [packageName, versionCode] of lastVersionByPackage) {
      versionState[packageName] = {
        versionCode,
        ...(lastVersionNameByPackage.has(packageName) ? { versionName: lastVersionNameByPackage.get(packageName) } : {}),
        ...(signerByPackage.has(packageName) ? { certificateSha256: signerByPackage.get(packageName) } : {})
      };
    }
    try {
      const tempVersionFile = VERSION_FILE + ".tmp";
      await fsp.writeFile(tempVersionFile, JSON.stringify(versionState, null, 2), { mode: 0o600 });
      await fsp.rename(tempVersionFile, VERSION_FILE);
    } catch (error) {
      if (previousVersion === undefined) lastVersionByPackage.delete(job.packageName);
      else lastVersionByPackage.set(job.packageName, previousVersion);
      if (previousVersionName === undefined) lastVersionNameByPackage.delete(job.packageName);
      else lastVersionNameByPackage.set(job.packageName, previousVersionName);
      if (previousSigner === undefined) signerByPackage.delete(job.packageName);
      else signerByPackage.set(job.packageName, previousSigner);
      throw error;
    }
    job.outputPath = outputPath;
    job.sha256 = digest;
    job.fileName = job.appName.replace(/[^a-zA-Z0-9._-]+/g, "-") + "-" + job.versionName + ".apk";
    job.status = "succeeded";
    job.completedAt = Date.now();
    appendLog(job, "\nAPK başarıyla üretildi. SHA-256: " + digest + "\n");
  } catch (error) {
    if (job.outputPath) {
      await fsp.rm(job.outputPath, { force: true }).catch(() => {});
      delete job.outputPath;
    }
    job.status = "failed";
    job.completedAt = Date.now();
    appendLog(job, "\nBUILD FAILED: " + (error?.stack || error?.message || String(error)) + "\n");
  } finally {
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(job.uploadPath, { force: true }).catch(() => {});
    if (job.launchAssetPath) await fsp.rm(job.launchAssetPath, { force: true }).catch(() => {});
    if (job.iconPath) await fsp.rm(job.iconPath, { force: true }).catch(() => {});
    job.updatedAt = Date.now();
  }
}

async function runQueue() {
  if (workerRunning) return;
  workerRunning = true;
  try {
    while (queue.length) {
      const job = queue.shift();
      await buildJob(job);
    }
  } finally {
    workerRunning = false;
  }
}

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "zuno-apk-builder",
    signingConfigured: signingConfigured(),
    queueLength: queue.length,
    active: workerRunning
  });
});

app.post("/api/builds", requireAuth, upload.fields([
  { name: "projectZip", maxCount: 1 },
  { name: "launchAsset", maxCount: 1 },
  { name: "appIcon", maxCount: 1 }
]), async (req, res) => {
  const uploaded = req.files || {};
  const projectFile = uploaded.projectZip?.[0];
  const launchFile = uploaded.launchAsset?.[0];
  const iconFile = uploaded.appIcon?.[0];
  try {
    if (!projectFile) throw new Error("Proje ZIP dosyası seçilmedi.");
    const packageName = String(req.body.packageName || "");
    const appName = String(req.body.appName || "Yeni Uygulama").trim().slice(0, 70);
    const profile = "release";
    if (!safeProjectId(packageName)) throw new Error("Paket kimliği com.ornek.uygulama biçiminde olmalı.");
    if (!appName) throw new Error("Uygulama adı boş olamaz.");
    const buildConfig = validateBuildConfig(req.body.buildConfig || {});
    if (["image", "video"].includes(buildConfig.launch.mode) && !launchFile) {
      throw new Error("Seçtiğin açılış türü için bir görsel veya video dosyası eklemelisin.");
    }
    if (buildConfig.launch.mode === "image" && launchFile && ![".png", ".jpg", ".jpeg", ".webp"].includes(path.extname(launchFile.originalname).toLowerCase())) {
      throw new Error("Açılış görseli PNG, JPG veya WebP olmalı.");
    }
    if (buildConfig.launch.mode === "video" && launchFile && ![".mp4", ".webm"].includes(path.extname(launchFile.originalname).toLowerCase())) {
      throw new Error("Açılış videosu MP4 veya WebM olmalı.");
    }
    if (launchFile && !["image", "video"].includes(buildConfig.launch.mode)) {
      throw new Error("Bu açılış türü dosya yüklemesi kullanmıyor.");
    }
    if (iconFile && ![".png", ".jpg", ".jpeg"].includes(path.extname(iconFile.originalname).toLowerCase())) {
      throw new Error("Uygulama simgesi PNG veya JPG olmalı.");
    }
    if (queue.length + (workerRunning ? 1 : 0) >= MAX_QUEUE) {
      throw new Error("Build kuyruğu dolu. Birkaç dakika sonra tekrar dene.");
    }

    const previousState = {
      versionCode: lastVersionByPackage.get(packageName) || 0,
      versionName: lastVersionNameByPackage.get(packageName)
    };
    const next = nextBuildVersion(previousState);
    const versionCode = req.body.versionCode ? Number(req.body.versionCode) : next.versionCode;
    const versionName = req.body.versionName ? String(req.body.versionName).trim() : next.versionName;
    if (!safeVersionName(versionName)) throw new Error("Sürüm adı geçersiz.");
    if (!Number.isSafeInteger(versionCode) || versionCode < 1 || versionCode > 2100000000) {
      throw new Error("Otomatik version code sınır dışında.");
    }
    if (versionCode <= previousState.versionCode) throw new Error("Sürüm kodu mevcut sürümden büyük olmalı.");

    const inFlight = [...jobs.values()].find(item =>
      item.packageName === packageName && (item.status === "queued" || item.status === "running")
    );
    if (inFlight) throw new Error("Bu uygulama için başka bir build zaten kuyrukta veya çalışıyor.");

    if (launchFile) {
      const extension = path.extname(launchFile.originalname).toLowerCase();
      buildConfig.launch.asset = "zuno-launch-asset" + extension;
    }
    const id = crypto.randomUUID();
    const job = {
      id, packageName, appName, versionName, versionCode, profile, buildConfig,
      uploadPath: projectFile.path,
      launchAssetPath: launchFile?.path || null,
      iconPath: iconFile?.path || null,
      status: "queued", logs: "Build işi kuyruğa alındı.\n",
      createdAt: Date.now(), updatedAt: Date.now()
    };
    jobs.set(id, job);
    queue.push(job);
    void runQueue();
    res.status(202).json({
      id, status: job.status, statusUrl: "/api/builds/" + id,
      versionName, versionCode, appName, packageName
    });
  } catch (error) {
    for (const file of [projectFile, launchFile, iconFile]) {
      if (file?.path) await fsp.rm(file.path, { force: true }).catch(() => {});
    }
    res.status(400).json({ error: error.message || "Build isteği kabul edilmedi." });
  }
});

app.get("/api/builds/:id", requireAuth, (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Build işi bulunamadı veya sunucu yeniden başladı." });
  res.json({
    id: job.id, status: job.status, packageName: job.packageName,
    appName: job.appName, versionName: job.versionName, versionCode: job.versionCode,
    profile: job.profile, permissions: job.buildConfig?.permissions || [],
    launch: job.buildConfig?.launch || { mode: "none" }, logs: job.logs,
    sha256: job.sha256 || null,
    downloadUrl: job.status === "succeeded" ? "/api/builds/" + job.id + "/apk" : null,
    createdAt: job.createdAt, startedAt: job.startedAt || null, completedAt: job.completedAt || null
  });
});

app.get("/api/builds/:id/apk", requireAuth, async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.status !== "succeeded" || !job.outputPath) {
    return res.status(404).json({ error: "İndirilebilir APK henüz hazır değil." });
  }
  try {
    await fsp.access(job.outputPath);
    res.download(job.outputPath, job.fileName);
  } catch {
    res.status(410).json({ error: "APK dosyası artık sunucuda bulunmuyor. Yeniden derle." });
  }
});

setInterval(async () => {
  const cutoff = Date.now() - JOB_TTL_MS;
  for (const [id, job] of jobs) {
    if (job.updatedAt < cutoff && job.status !== "running" && job.status !== "queued") {
      jobs.delete(id);
      if (job.outputPath) await fsp.rm(job.outputPath, { force: true }).catch(() => {});
    }
  }
}, 30 * 60 * 1000).unref();

app.use((error, _req, res, _next) => {
  const status = error instanceof multer.MulterError ? 413 : 500;
  res.status(status).json({ error: error.message || "Build API hatası." });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log("ZUNO APK Builder API listening on port " + PORT);
  if (!API_KEY) console.error("BUILD_API_KEY is missing; all build requests will be rejected.");
});
