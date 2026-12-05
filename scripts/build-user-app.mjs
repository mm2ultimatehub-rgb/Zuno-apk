import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import {
  validateBuildConfig,
  nextBuildVersion,
  permissionManifestLines,
  createLaunchScript
} from "../builder-api/build-config.mjs";
import {
  extractApkSignerFingerprint,
  extractKeystoreFingerprint,
  parseApkMetadata
} from "../builder-api/verification.mjs";

const require = createRequire(path.join(process.cwd(), "builder-api", "package.json"));
const yauzl = require("yauzl");
const GATEWAY = String(process.env.BUILD_GATEWAY_URL || "").replace(/\/+$/, "");
const JOB_ID = String(process.env.BUILD_JOB_ID || "");
const OIDC_AUDIENCE = "zuno-apk-builder";
const BUILD_TOOLS_VERSION = process.env.ANDROID_BUILD_TOOLS_VERSION || "35.0.0";
const ANDROID_HOME = process.env.ANDROID_HOME || "/usr/local/lib/android/sdk";
const MAX_EXPANDED_BYTES = 160 * 1024 * 1024;
const MAX_FILES = 2000;
const logs = [];
let progressHeartbeat = null;
let progressHeartbeatRunning = false;

if (!/^https:\/\//i.test(GATEWAY)) throw new Error("BUILD_GATEWAY_URL must be an HTTPS Worker URL.");
if (!/^[0-9a-f-]{36}$/i.test(JOB_ID)) throw new Error("BUILD_JOB_ID is invalid.");

function appendLog(value) {
  const clean = String(value || "").replace(/\r/g, "");
  if (!clean) return;
  logs.push(clean);
  while (logs.join("").length > 18000) logs.shift();
  process.stdout.write(clean);
}

async function getOidcToken() {
  const endpoint = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!endpoint || !requestToken) throw new Error("GitHub Actions OIDC token is unavailable. Ensure id-token: write permission.");
  const url = new URL(endpoint);
  url.searchParams.set("audience", OIDC_AUDIENCE);
  const response = await fetch(url, {
    headers: { Authorization: "Bearer " + requestToken },
    cache: "no-store"
  });
  if (!response.ok) throw new Error("GitHub OIDC token request failed: HTTP " + response.status);
  const body = await response.json();
  if (typeof body.value !== "string" || !body.value) throw new Error("GitHub OIDC token response was empty.");
  return body.value;
}

async function gateway(pathname, options = {}) {
  const token = await getOidcToken();
  const headers = new Headers(options.headers || {});
  headers.set("Authorization", "Bearer " + token);
  const response = await fetch(GATEWAY + pathname, {
    method: options.method || "GET",
    headers,
    body: options.body,
    cache: "no-store"
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error("Builder gateway HTTP " + response.status + ": " + body.slice(0, 1200));
  }
  return response;
}

async function updateStatus(status, extra = {}) {
  await gateway("/internal/jobs/" + JOB_ID + "/status", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      status,
      logs: logs.join("").slice(-18000),
      ...extra
    })
  });
}

function startProgressHeartbeat() {
  if (progressHeartbeat) return;
  progressHeartbeat = setInterval(async () => {
    if (progressHeartbeatRunning) return;
    progressHeartbeatRunning = true;
    try {
      await updateStatus("running");
    } catch (error) {
      console.warn("Could not refresh build progress:", error.message || error);
    } finally {
      progressHeartbeatRunning = false;
    }
  }, 15000);
  progressHeartbeat.unref?.();
}

function stopProgressHeartbeat() {
  if (progressHeartbeat) clearInterval(progressHeartbeat);
  progressHeartbeat = null;
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const childEnv = { ...process.env, CI: "1", ...(options.env || {}) };
    delete childEnv.ACTIONS_ID_TOKEN_REQUEST_URL;
    delete childEnv.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
    const child = spawn(command, args, {
      cwd: options.cwd || process.cwd(),
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let output = "";
    const add = chunk => {
      const value = chunk.toString();
      output = (output + value).slice(-18000);
      if (options.onOutput) options.onOutput(value);
      else appendLog(value);
    };
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5000).unref();
    }, options.timeoutMs || 45 * 60 * 1000);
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
    yauzl.open(zipPath, {
      lazyEntries: true,
      decodeStrings: true,
      autoClose: true,
      validateEntrySizes: true,
      strictFileNames: true
    }, (openError, zip) => {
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
          return fail(new Error("Unsafe ZIP path or symbolic link: " + rawName));
        }
        if (parts.some(part => part === ".git" || part === "node_modules" || part === ".github")) {
          zip.readEntry();
          return;
        }
        if (normalized.endsWith("/")) {
          fsp.mkdir(path.join(destination, ...parts.filter(Boolean)), { recursive: true })
            .then(() => zip.readEntry()).catch(fail);
          return;
        }
        count++;
        expanded += Number(entry.uncompressedSize || 0);
        if (count > MAX_FILES) return fail(new Error("ZIP contains more than " + MAX_FILES + " files."));
        if (expanded > MAX_EXPANDED_BYTES) return fail(new Error("Expanded ZIP is larger than 160 MB."));
        const target = path.resolve(destination, ...parts);
        const base = path.resolve(destination) + path.sep;
        if (!target.startsWith(base)) return fail(new Error("ZIP entry escapes the build directory."));
        fsp.mkdir(path.dirname(target), { recursive: true }).then(() => {
          zip.openReadStream(entry, (streamError, readStream) => {
            if (streamError) return fail(streamError);
            const output = fs.createWriteStream(target, { flags: "wx", mode: 0o600 });
            readStream.pipe(output);
            output.once("finish", () => zip.readEntry());
            output.once("error", fail);
            readStream.once("error", fail);
          });
        }).catch(fail);
      });
      zip.readEntry();
    });
  });
}

async function findProjectRoot(extracted) {
  for (const name of ["", "dist", "build", "www"]) {
    const candidate = name ? path.join(extracted, name) : extracted;
    try {
      await fsp.access(path.join(candidate, "index.html"));
      return candidate;
    } catch {}
  }
  const entries = await fsp.readdir(extracted, { withFileTypes: true });
  const directories = entries.filter(entry => entry.isDirectory() && !entry.name.startsWith("."));
  if (directories.length === 1 && entries.length === 1) {
    for (const name of ["", "dist", "build", "www"]) {
      const candidate = path.join(extracted, directories[0].name, name);
      try {
        await fsp.access(path.join(candidate, "index.html"));
        return candidate;
      } catch {}
    }
  }
  throw new Error("index.html was not found. Upload a ready web build (or Vite dist folder), not raw React/Vite source.");
}

async function copyWebFiles(source, target) {
  const ignored = new Set([".git", "node_modules", "android", "ios", "dist", "build", ".DS_Store", "__MACOSX"]);
  let copied = 0;
  async function walk(from, to) {
    const entries = await fsp.readdir(from, { withFileTypes: true });
    for (const entry of entries) {
      if (ignored.has(entry.name) || entry.name === "zuno-project.json" || entry.name === "zuno-build-config.json") continue;
      const sourcePath = path.join(from, entry.name);
      const targetPath = path.join(to, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await fsp.mkdir(targetPath, { recursive: true });
        await walk(sourcePath, targetPath);
      } else if (entry.isFile()) {
        await fsp.mkdir(path.dirname(targetPath), { recursive: true });
        await fsp.copyFile(sourcePath, targetPath);
        copied++;
      }
    }
  }
  await walk(source, target);
  await fsp.access(path.join(target, "index.html"));
  if (!copied) throw new Error("No deployable web files found in the archive.");
  return copied;
}

function xmlEscape(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

async function applyPermissions(workDir, permissions) {
  const manifestPath = path.join(workDir, "android", "app", "src", "main", "AndroidManifest.xml");
  let manifest = await fsp.readFile(manifestPath, "utf8");
  const lines = permissionManifestLines(permissions);
  const missing = lines.filter(line => {
    const name = (line.match(/android:name="([^"]+)"/) || [])[1];
    return name && !manifest.includes('android:name="' + name + '"');
  });
  if (missing.length) {
    const app = manifest.indexOf("<application");
    if (app < 0) throw new Error("Android manifest application element is missing.");
    manifest = manifest.slice(0, app) + missing.join("\n    ") + "\n    " + manifest.slice(app);
    await fsp.writeFile(manifestPath, manifest);
  }

  const stringsPath = path.join(workDir, "android", "app", "src", "main", "res", "values", "strings.xml");
  let strings = await fsp.readFile(stringsPath, "utf8");
  if (/<string\s+name="app_name">[\s\S]*?<\/string>/.test(strings)) {
    strings = strings.replace(/<string\s+name="app_name">[\s\S]*?<\/string>/,
      "<string name=\"app_name\">" + xmlEscape(appNameGlobal) + "</string>");
  } else {
    strings = strings.replace("</resources>", "<string name=\"app_name\">" + xmlEscape(appNameGlobal) + "</string>\n</resources>");
  }
  await fsp.writeFile(stringsPath, strings);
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

async function configureGradle(workDir, versionName, versionCode) {
  const gradlePath = path.join(workDir, "android", "app", "build.gradle");
  let gradle = await fsp.readFile(gradlePath, "utf8");
  if (!/versionCode\s+\d+/.test(gradle) || !/versionName\s+["'][^"']+["']/.test(gradle)) {
    throw new Error("Capacitor Gradle versionCode/versionName fields were not found.");
  }
  gradle = gradle.replace(/versionCode\s+\d+/, "versionCode " + versionCode);
  gradle = gradle.replace(/versionName\s+["'][^"']+["']/, 'versionName "' + versionName + '"');

  const signing = [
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
    if (!/android\s*\{/.test(gradle)) throw new Error("Android Gradle block was not found.");
    gradle = gradle.replace(/android\s*\{/, match => match + "\n    " + signing.replace(/\n/g, "\n    ") + "\n");
    if (!/buildTypes\s*\{\s*release\s*\{/.test(gradle)) throw new Error("Release build type was not found.");
    gradle = gradle.replace(/(buildTypes\s*\{\s*release\s*\{)/,
      "$1\n            signingConfig signingConfigs.zunoRelease");
  }
  await fsp.writeFile(gradlePath, gradle);
}

async function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

let appNameGlobal = "";

async function main() {
  const temporary = await fsp.mkdtemp(path.join(os.tmpdir(), "zuno-user-apk-"));
  const sourceZip = path.join(temporary, "source.zip");
  const extracted = path.join(temporary, "source");
  const workDir = path.join(temporary, "app");
  const webDir = path.join(workDir, "www");

  try {
    appendLog("Build isteği alındı. GitHub Actions derleme makinesi hazır.\n");
    const jobResponse = await gateway("/internal/jobs/" + JOB_ID);
    const job = await jobResponse.json();
    appNameGlobal = job.appName;
    if (!job.packageName || !job.packageHash || !job.buildConfig) throw new Error("Build job metadata is incomplete.");
    const buildConfig = validateBuildConfig(job.buildConfig);
    const packageHash = job.packageHash;

    await updateStatus("running", { logs: logs.join("") });
    startProgressHeartbeat();
    appendLog("Kaynak ZIP güvenli depodan indiriliyor...\n");
    const zipResponse = await gateway("/internal/jobs/" + JOB_ID + "/source");
    await fsp.writeFile(sourceZip, Buffer.from(await zipResponse.arrayBuffer()));
    await fsp.mkdir(extracted, { recursive: true });
    const archiveStats = await extractZip(sourceZip, extracted);
    if (!archiveStats.count) throw new Error("Source ZIP is empty.");
    appendLog("ZIP doğrulandı · " + archiveStats.count + " dosya · " +
      (archiveStats.expanded / 1024 / 1024).toFixed(2) + " MB açılmış boyut.\n");
    const projectRoot = await findProjectRoot(extracted);
    await fsp.mkdir(webDir, { recursive: true });
    const copied = await copyWebFiles(projectRoot, webDir);

    if (["image", "video"].includes(buildConfig.launch.mode)) {
      appendLog("Açılış medya dosyası alınıyor...\n");
      const media = await gateway("/internal/jobs/" + JOB_ID + "/launch-asset");
      await fsp.writeFile(path.join(webDir, buildConfig.launch.asset), Buffer.from(await media.arrayBuffer()));
    }
    if (job.hasAppIcon) {
      try {
        const icon = await gateway("/internal/jobs/" + JOB_ID + "/app-icon");
        const iconPath = path.join(temporary, "app-icon");
        await fsp.writeFile(iconPath, Buffer.from(await icon.arrayBuffer()));
        job.iconPath = iconPath;
      } catch (error) {
        if (!String(error.message).includes("HTTP 404")) throw error;
      }
    }

    await applyLaunchExperience(webDir, buildConfig.launch, job.appName);
    appendLog(copied + " web dosyası Android uygulamasına hazırlandı.\n");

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

    appendLog("Capacitor bağımlılıkları kuruluyor...\n");
    await run("npm", ["install", "--no-audit", "--no-fund"], {
      cwd: workDir,
      onOutput: value => appendLog(value)
    });
    appendLog("Android projesi oluşturuluyor...\n");
    await run("npx", ["cap", "add", "android"], { cwd: workDir, onOutput: appendLog });
    await run("npx", ["cap", "sync", "android"], { cwd: workDir, onOutput: appendLog });
    await applyPermissions(workDir, buildConfig.permissions);

    if (job.iconPath) {
      const iconRes = path.join(workDir, "android", "app", "src", "main", "res");
      await run("java", ["-cp", path.join(process.cwd(), "builder-api"), "GenerateIcons", job.iconPath, iconRes], {
        cwd: workDir,
        onOutput: appendLog
      });
      const manifestPath = path.join(workDir, "android", "app", "src", "main", "AndroidManifest.xml");
      let manifest = await fsp.readFile(manifestPath, "utf8");
      manifest = manifest.replace(/\s+android:roundIcon="[^"]*"/, "");
      await fsp.writeFile(manifestPath, manifest);
    }

    appendLog("Uygulamaya özel imza anahtarı denetleniyor...\n");
    const signingResponse = await gateway("/internal/apps/" + packageHash + "/signing");
    const signingData = await signingResponse.json();
    let signing = signingData.signing;
    const keystorePath = path.join(workDir, "android", "app", "zuno-release.keystore");
    if (signingData.exists) {
      await fsp.writeFile(keystorePath, Buffer.from(signing.keystoreBase64, "base64"), { mode: 0o600 });
    } else {
      const password = crypto.randomBytes(32).toString("base64url");
      const alias = "zuno";
      await run("keytool", [
        "-genkeypair", "-noprompt", "-storetype", "PKCS12",
        "-keystore", keystorePath,
        "-storepass:env", "ZUNO_GENERATED_KEY_PASSWORD",
        "-keypass:env", "ZUNO_GENERATED_KEY_PASSWORD",
        "-alias", alias, "-keyalg", "RSA", "-keysize", "2048",
        "-validity", "10000", "-dname", "CN=ZUNO Generated App, O=ZUNO App Builder, C=US"
      ], {
        cwd: workDir,
        env: { ZUNO_GENERATED_KEY_PASSWORD: password },
        onOutput: appendLog
      });
      const keyBuffer = await fsp.readFile(keystorePath);
      signing = { keystoreBase64: keyBuffer.toString("base64"), password, alias };
      await gateway("/internal/apps/" + packageHash + "/signing", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...signing, packageName: job.packageName })
      });
      appendLog("Uygulama için özel ve kalıcı Release anahtarı oluşturuldu.\n");
    }

    const versionResponse = await gateway("/internal/apps/" + packageHash + "/version");
    const previousVersion = await versionResponse.json();
    const nextVersion = nextBuildVersion(previousVersion);
    await configureGradle(workDir, nextVersion.versionName, nextVersion.versionCode);

    appendLog("Android Release APK derleniyor...\n");
    await fsp.chmod(path.join(workDir, "android", "gradlew"), 0o755);
    await run("./gradlew", ["--no-daemon", "assembleRelease"], {
      cwd: path.join(workDir, "android"),
      timeoutMs: 45 * 60 * 1000,
      env: {
        GRADLE_OPTS: "-Dorg.gradle.daemon=false -Dorg.gradle.jvmargs=-Xmx3g",
        ZUNO_KEYSTORE_PASSWORD: signing.password,
        ZUNO_KEY_ALIAS: signing.alias,
        ZUNO_KEY_PASSWORD: signing.password
      },
      onOutput: appendLog
    });

    const apkPath = path.join(workDir, "android", "app", "build", "outputs", "apk", "release", "app-release.apk");
    await fsp.access(apkPath);
    const buildTools = path.join(ANDROID_HOME, "build-tools", BUILD_TOOLS_VERSION);
    const signer = path.join(buildTools, "apksigner");
    const aapt = path.join(buildTools, "aapt");

    const signerReport = await run(signer, ["verify", "--verbose", "--print-certs", apkPath], { cwd: workDir, onOutput: appendLog });
    const apkCertificate = extractApkSignerFingerprint(signerReport);
    const keyReport = await run("keytool", ["-list", "-v", "-keystore", keystorePath,
      "-alias", signing.alias, "-storepass:env", "ZUNO_KEYSTORE_PASSWORD"], {
      cwd: workDir,
      env: { ZUNO_KEYSTORE_PASSWORD: signing.password },
      onOutput: appendLog
    });
    const keyCertificate = extractKeystoreFingerprint(keyReport);
    if (!apkCertificate || !keyCertificate || apkCertificate !== keyCertificate) {
      throw new Error("APK signer does not match the app's saved Release keystore.");
    }
    if (previousVersion.certificateSha256 && previousVersion.certificateSha256 !== apkCertificate) {
      throw new Error("App signing certificate changed. Update build was blocked.");
    }

    const badging = await run(aapt, ["dump", "badging", apkPath], { cwd: workDir, onOutput: appendLog });
    const actual = parseApkMetadata(badging);
    if (actual.packageName !== job.packageName ||
        actual.versionCode !== nextVersion.versionCode ||
        actual.versionName !== nextVersion.versionName) {
      throw new Error("APK package/version metadata mismatch.");
    }

    const digest = await sha256File(apkPath);
    const fileName = job.appName.replace(/[^a-zA-Z0-9._-]+/g, "-") + "-" + nextVersion.versionName + ".apk";
    await gateway("/internal/apps/" + packageHash + "/version", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        versionCode: nextVersion.versionCode,
        versionName: nextVersion.versionName,
        certificateSha256: apkCertificate
      })
    });

    appendLog("APK imzası, paket kimliği ve sürüm bilgileri doğrulandı. APK güvenli depoya gönderiliyor...\n");
    const apkBytes = await fsp.readFile(apkPath);
    const metadata = Buffer.from(JSON.stringify({
      packageName: job.packageName,
      versionName: nextVersion.versionName,
      versionCode: nextVersion.versionCode,
      certificateSha256: apkCertificate,
      sha256: digest,
      fileName
    })).toString("base64url");
    await gateway("/internal/jobs/" + JOB_ID + "/result", {
      method: "PUT",
      headers: {
        "Content-Type": "application/vnd.android.package-archive",
        "X-APK-Metadata": metadata
      },
      body: apkBytes
    });

    appendLog("\nİmzalı APK hazır: " + fileName + "\nSHA-256: " + digest + "\n");
    await updateStatus("succeeded", {
      versionName: nextVersion.versionName,
      versionCode: nextVersion.versionCode,
      logs: logs.join("")
    });
  } catch (error) {
    stopProgressHeartbeat();
    appendLog("\nBUILD FAILED: " + (error?.stack || error?.message || String(error)) + "\n");
    try {
      await updateStatus("failed", { logs: logs.join("") });
    } catch (statusError) {
      console.error("Could not report build failure:", statusError.message);
    }
    throw error;
  } finally {
    stopProgressHeartbeat();
    await fsp.rm(temporary, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch(error => {
  console.error(error?.stack || error?.message || String(error));
  process.exitCode = 1;
});
