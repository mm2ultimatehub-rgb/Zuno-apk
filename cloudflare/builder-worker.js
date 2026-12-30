const GITHUB_OWNER = "mm2ultimatehub-rgb";
const GITHUB_REPO = "Zuno-apk";
const GITHUB_WORKFLOW = "build-user-app.yml";
const OIDC_AUDIENCE = "zuno-apk-builder";
const MAX_SOURCE_BYTES = 20 * 1024 * 1024;
const MAX_APK_BYTES = 24 * 1024 * 1024;
const encoder = new TextEncoder();

let jwksCache = null;
let jwksFetchedAt = 0;

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers }
  });
}

function corsHeaders(request) {
  const origin = request.headers.get("Origin") || "";
  const allowed = new Set([
    "https://mm2ultimatehub-rgb.github.io",
    "https://localhost",
    "http://localhost",
    "capacitor://localhost"
  ]);
  const headers = {
    "access-control-allow-methods": "GET,POST,PUT,PATCH,OPTIONS",
    "access-control-allow-headers": "Authorization,Content-Type,X-Upload-Size,X-Upload-Name",
    "access-control-max-age": "600",
    "vary": "Origin",
    "x-content-type-options": "nosniff"
  };
  if (allowed.has(origin)) headers["access-control-allow-origin"] = origin;
  return headers;
}

function withCors(response, headers) {
  const next = new Headers(response.headers);
  for (const [key, value] of Object.entries(headers)) next.set(key, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers: next });
}

function bearer(request) {
  const value = request.headers.get("Authorization") || "";
  return value.startsWith("Bearer ") ? value.slice(7) : "";
}

function equalSecret(a, b) {
  const left = encoder.encode(String(a || ""));
  const right = encoder.encode(String(b || ""));
  let diff = left.length ^ right.length;
  const size = Math.max(left.length, right.length);
  for (let i = 0; i < size; i++) diff |= (left[i] || 0) ^ (right[i] || 0);
  return diff === 0;
}

function base64UrlToBytes(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
  const raw = atob(padded);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function decodeJwtPart(value) {
  return JSON.parse(new TextDecoder().decode(base64UrlToBytes(value)));
}

async function getGitHubJwks() {
  if (jwksCache && Date.now() - jwksFetchedAt < 60 * 60 * 1000) return jwksCache;
  const response = await fetch("https://token.actions.githubusercontent.com/.well-known/jwks", {
    cf: { cacheTtl: 3600, cacheEverything: true }
  });
  if (!response.ok) throw new Error("GitHub OIDC signing keys could not be loaded.");
  jwksCache = await response.json();
  jwksFetchedAt = Date.now();
  return jwksCache;
}

async function verifyGitHubActions(request) {
  const token = bearer(request);
  if (!token) throw new Error("GitHub Actions OIDC token is missing.");
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("GitHub Actions OIDC token is malformed.");

  const header = decodeJwtPart(parts[0]);
  const claims = decodeJwtPart(parts[1]);
  if (header.alg !== "RS256" || !header.kid) throw new Error("Unsupported GitHub OIDC signing algorithm.");
  if (claims.iss !== "https://token.actions.githubusercontent.com") throw new Error("OIDC issuer mismatch.");
  if (claims.aud !== OIDC_AUDIENCE && !(Array.isArray(claims.aud) && claims.aud.includes(OIDC_AUDIENCE))) {
    throw new Error("OIDC audience mismatch.");
  }
  if (!claims.exp || claims.exp < Math.floor(Date.now() / 1000) - 10) throw new Error("GitHub OIDC token has expired.");
  if (claims.repository !== GITHUB_OWNER + "/" + GITHUB_REPO) throw new Error("GitHub repository is not authorized.");
  if (claims.ref !== "refs/heads/main") throw new Error("Only the main branch can access build storage.");
  if (claims.event_name !== "workflow_dispatch") throw new Error("Only workflow_dispatch runs can access build storage.");
  const allowedWorkflow = GITHUB_OWNER + "/" + GITHUB_REPO + "/.github/workflows/" + GITHUB_WORKFLOW + "@refs/heads/main";
  if (claims.workflow_ref !== allowedWorkflow) throw new Error("Workflow identity is not authorized.");

  const jwks = await getGitHubJwks();
  const jwk = (jwks.keys || []).find(item => item.kid === header.kid);
  if (!jwk) throw new Error("GitHub OIDC signing key was not found.");
  const publicKey = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const valid = await crypto.subtle.verify(
    { name: "RSASSA-PKCS1-v1_5" },
    publicKey,
    base64UrlToBytes(parts[2]),
    encoder.encode(parts[0] + "." + parts[1])
  );
  if (!valid) throw new Error("GitHub OIDC signature verification failed.");
  return claims;
}

async function readJob(env, id) {
  const object = await env.BUILDS.get("jobs/" + id + "/job.json");
  return object ? JSON.parse(object) : null;
}

async function writeJob(env, job) {
  job.updatedAt = new Date().toISOString();
  await env.BUILDS.put("jobs/" + job.id + "/job.json", JSON.stringify(job), { expirationTtl: 14 * 24 * 60 * 60 });
}

function validId(value) {
  return /^[0-9a-f-]{36}$/i.test(value || "");
}

function validPackageHash(value) {
  return /^[0-9a-f]{64}$/i.test(value || "");
}

function validPackageName(value) {
  return typeof value === "string" &&
    /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/.test(value) &&
    value.length <= 180;
}

async function requirePublicKey(request, env) {
  if (!env.BUILDER_ACCESS_KEY) throw new Error("Builder access key has not been configured.");
  if (!equalSecret(bearer(request), env.BUILDER_ACCESS_KEY)) {
    const error = new Error("Geçersiz veya eksik Builder erişim anahtarı.");
    error.status = 401;
    throw error;
  }
}

async function requireActions(request) {
  try {
    return await verifyGitHubActions(request);
  } catch (error) {
    const denied = new Error(error.message || "GitHub Actions kimliği doğrulanamadı.");
    denied.status = 403;
    throw denied;
  }
}

async function dispatchWorkflow(env, job) {
  if (!env.GITHUB_TOKEN) throw new Error("Worker secret GITHUB_TOKEN is not configured.");
  const response = await fetch(
    "https://api.github.com/repos/" + GITHUB_OWNER + "/" + GITHUB_REPO +
      "/actions/workflows/" + GITHUB_WORKFLOW + "/dispatches",
    {
      method: "POST",
      headers: {
        "authorization": "Bearer " + env.GITHUB_TOKEN,
        "accept": "application/vnd.github+json",
        "content-type": "application/json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "ZUNO-APK-Builder"
      },
      body: JSON.stringify({
        ref: "main",
        inputs: {
          job_id: job.id,
          package_hash: job.packageHash
        }
      })
    }
  );
  if (response.status !== 204) {
    const details = (await response.text()).slice(0, 1200);
    throw new Error("GitHub Actions could not be started (HTTP " + response.status + "): " + details);
  }
}

async function handleHealth(env) {
  return json({
    ok: Boolean(env.BUILDS && env.GITHUB_TOKEN && env.BUILDER_ACCESS_KEY),
    service: "zuno-github-actions-builder",
    storageConfigured: Boolean(env.BUILDS),
    githubDispatchConfigured: Boolean(env.GITHUB_TOKEN),
    accessConfigured: Boolean(env.BUILDER_ACCESS_KEY),
    buildEngine: "GitHub Actions"
  });
}

async function createBuild(request, env) {
  await requirePublicKey(request, env);
  if (!env.BUILDS) return json({ error: "Private Workers KV storage is not bound to this Worker yet." }, 503);
  const body = await request.json();
  const appName = String(body.appName || "").trim().slice(0, 70);
  const packageName = String(body.packageName || "");
  if (!appName) return json({ error: "Uygulama adı boş olamaz." }, 400);
  if (!validPackageName(packageName)) return json({ error: "Android paket kimliği geçersiz." }, 400);

  const buildConfig = body.buildConfig && typeof body.buildConfig === "object" ? body.buildConfig : {};
  const permissions = Array.isArray(buildConfig.permissions) ? [...new Set(buildConfig.permissions.map(String))] : [];
  const allowedPermissions = new Set([
    "CAMERA", "MICROPHONE", "LOCATION_APPROXIMATE", "LOCATION_PRECISE",
    "NOTIFICATIONS", "PHOTOS", "VIDEOS", "AUDIO_FILES", "VIBRATE"
  ]);
  if (permissions.some(value => !allowedPermissions.has(value))) return json({ error: "Desteklenmeyen Android izni seçildi." }, 400);

  const launch = buildConfig.launch && typeof buildConfig.launch === "object" ? buildConfig.launch : { mode: "brand" };
  const mode = String(launch.mode || "brand");
  if (!["none", "brand", "image", "video", "youtube", "vimeo"].includes(mode)) {
    return json({ error: "Açılış türü desteklenmiyor." }, 400);
  }
  const duration = Number(launch.durationSeconds ?? 4);
  if (!Number.isInteger(duration) || duration < 2 || duration > 15) return json({ error: "Açılış süresi 2–15 saniye arasında olmalı." }, 400);

  const launchExtension = String(body.launchExtension || "").toLowerCase().replace(/^\./, "");
  const appIconExtension = String(body.appIconExtension || "").toLowerCase().replace(/^\./, "");
  const hasLaunchAsset = body.hasLaunchAsset === true;
  const hasAppIcon = body.hasAppIcon === true;
  if (["image", "video"].includes(mode) && !hasLaunchAsset) return json({ error: "Açılış dosyası seçilmedi." }, 400);
  if (hasLaunchAsset && !["image", "video"].includes(mode)) return json({ error: "Seçilen açılış türü dosya kabul etmiyor." }, 400);
  if (hasLaunchAsset) {
    const allowed = mode === "video" ? ["mp4", "webm"] : ["png", "jpg", "jpeg", "webp"];
    if (!allowed.includes(launchExtension)) return json({ error: "Açılış dosyasının uzantısı seçilen türle uyuşmuyor." }, 400);
  }
  if (hasAppIcon && !["png", "jpg", "jpeg"].includes(appIconExtension)) return json({ error: "Uygulama simgesi PNG veya JPG olmalı." }, 400);

  const id = crypto.randomUUID();
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(packageName.toLowerCase()));
  const packageHash = Array.from(new Uint8Array(digest)).map(value => value.toString(16).padStart(2, "0")).join("");
  buildConfig.permissions = permissions;
  buildConfig.launch = { ...launch, mode, durationSeconds: duration };
  if (hasLaunchAsset) buildConfig.launch.asset = "zuno-launch-asset." + launchExtension;

  const job = {
    id,
    packageHash,
    appName,
    packageName,
    buildConfig,
    status: "uploading",
    logs: "Build isteği alındı. Kaynak dosyalar aktarılıyor.",
    sourceBytes: 0,
    hasLaunchAsset,
    hasAppIcon,
    launchExtension,
    appIconExtension,
    sourceUploaded: false,
    launchAssetUploaded: false,
    appIconUploaded: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    versionName: null,
    versionCode: null,
    sha256: null,
    fileName: null
  };
  await env.BUILDS.put("jobs/" + id + "/spec.json", JSON.stringify({
    appName, packageName, packageHash, buildConfig
  }), { expirationTtl: 14 * 24 * 60 * 60 });
  await writeJob(env, job);
  return json({ id, status: "uploading", statusUrl: "/api/builds/" + id, appName, packageName }, 201);
}

async function uploadBuildFile(request, env, id, kind) {
  await requirePublicKey(request, env);
  if (!validId(id)) return json({ error: "Geçersiz build kimliği." }, 400);
  const job = await readJob(env, id);
  if (!job) return json({ error: "Build kaydı bulunamadı." }, 404);
  if (job.status !== "uploading") return json({ error: "Build dosya yükleme aşamasında değil." }, 409);

  const size = Number(request.headers.get("X-Upload-Size") || request.headers.get("Content-Length") || 0);
  if (!Number.isSafeInteger(size) || size < 1) return json({ error: "Dosya boyutu başlığında hata var." }, 400);
  if (kind === "source" && size > MAX_SOURCE_BYTES) return json({ error: "Proje ZIP dosyası 20 MiB sınırını aşıyor." }, 413);
  if (kind === "launch-asset" && (!job.hasLaunchAsset || size > 24 * 1024 * 1024)) return json({ error: "Açılış dosyası geçersiz veya 24 MB sınırını aşıyor." }, 413);
  if (kind === "app-icon" && (!job.hasAppIcon || size > 8 * 1024 * 1024)) return json({ error: "Uygulama simgesi geçersiz veya 8 MB sınırını aşıyor." }, 413);

  let key = "";
  let contentType = "application/octet-stream";
  if (kind === "source") {
    key = "jobs/" + id + "/source.zip";
    contentType = "application/zip";
  } else if (kind === "launch-asset") {
    key = "jobs/" + id + "/launch-asset." + job.launchExtension;
    contentType = job.launchExtension === "mp4" ? "video/mp4"
      : job.launchExtension === "webm" ? "video/webm"
      : job.launchExtension === "png" ? "image/png"
      : job.launchExtension === "webp" ? "image/webp"
      : "image/jpeg";
    job.launchAssetKey = key;
    job.launchAssetUploaded = true;
  } else if (kind === "app-icon") {
    key = "jobs/" + id + "/app-icon." + job.appIconExtension;
    contentType = job.appIconExtension === "png" ? "image/png" : "image/jpeg";
    job.appIconKey = key;
    job.appIconUploaded = true;
  }
  if (!request.body) return json({ error: "Dosya içeriği boş." }, 400);
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength !== size) return json({ error: "Dosya boyutu bildirilen değerle eşleşmiyor." }, 400);
  if (bytes.byteLength > 25 * 1024 * 1024) return json({ error: "Dosya Workers KV 25 MiB değer sınırını aşıyor." }, 413);
  await env.BUILDS.put(key, bytes, { expirationTtl: 24 * 60 * 60 });
  if (kind === "source") {
    job.sourceBytes = size;
    job.sourceUploaded = true;
  }
  await writeJob(env, job);
  return json({ ok: true, uploaded: kind, size });
}

async function startBuild(request, env, id) {
  await requirePublicKey(request, env);
  if (!validId(id)) return json({ error: "Geçersiz build kimliği." }, 400);
  const job = await readJob(env, id);
  if (!job) return json({ error: "Build kaydı bulunamadı." }, 404);
  if (job.status !== "uploading") return json({ error: "Build zaten başlatılmış." }, 409);
  if (!job.sourceUploaded) return json({ error: "Proje ZIP dosyası henüz yüklenmedi." }, 409);
  if (job.hasLaunchAsset && !job.launchAssetUploaded) return json({ error: "Açılış dosyası henüz yüklenmedi." }, 409);
  if (job.hasAppIcon && !job.appIconUploaded) return json({ error: "Uygulama simgesi henüz yüklenmedi." }, 409);

  job.status = "queued";
  job.logs = "Dosya aktarımı tamamlandı. GitHub Actions derleme kuyruğuna gönderiliyor.";
  await writeJob(env, job);
  try {
    await dispatchWorkflow(env, job);
  } catch (error) {
    job.status = "failed";
    job.logs = String(error.message || error);
    await writeJob(env, job);
    await Promise.all([
      env.BUILDS.delete("jobs/" + id + "/source.zip"),
      env.BUILDS.delete("jobs/" + id + "/spec.json"),
      job.launchAssetKey ? env.BUILDS.delete(job.launchAssetKey) : Promise.resolve(),
      job.appIconKey ? env.BUILDS.delete(job.appIconKey) : Promise.resolve()
    ]);
    return json({ error: job.logs }, 502);
  }
  return json({ id, status: "queued", appName: job.appName, packageName: job.packageName }, 202);
}

async function internalJob(request, env, id, suffix) {
  if (!validId(id)) return json({ error: "Invalid build ID." }, 400);
  const job = await readJob(env, id);
  if (!job) return json({ error: "Build job not found." }, 404);

  if (request.method === "GET" && suffix === "") {
    const spec = await env.BUILDS.get("jobs/" + id + "/spec.json");
    return json({
      id: job.id,
      appName: job.appName,
      packageName: job.packageName,
      packageHash: job.packageHash,
      buildConfig: spec ? JSON.parse(spec).buildConfig : null,
      sourceBytes: job.sourceBytes,
      hasAppIcon: Boolean(job.appIconKey)
    });
  }

  if (request.method === "GET" && suffix === "/source") {
    const file = await env.BUILDS.get("jobs/" + id + "/source.zip", "arrayBuffer");
    if (!file) return json({ error: "Source archive not found." }, 404);
    return new Response(file, {
      headers: { "content-type": "application/zip", "cache-control": "no-store" }
    });
  }

  if (request.method === "GET" && suffix === "/launch-asset") {
    if (!job.launchAssetKey) return json({ error: "No launch asset." }, 404);
    const file = await env.BUILDS.get(job.launchAssetKey, "arrayBuffer");
    if (!file) return json({ error: "Launch asset not found." }, 404);
    const type = job.launchExtension === "mp4" ? "video/mp4" : job.launchExtension === "webm" ? "video/webm"
      : job.launchExtension === "png" ? "image/png" : job.launchExtension === "webp" ? "image/webp" : "image/jpeg";
    return new Response(file, { headers: { "content-type": type, "cache-control": "no-store" } });
  }

  if (request.method === "GET" && suffix === "/app-icon") {
    if (!job.appIconKey) return json({ error: "No app icon." }, 404);
    const file = await env.BUILDS.get(job.appIconKey, "arrayBuffer");
    if (!file) return json({ error: "App icon not found." }, 404);
    return new Response(file, { headers: { "content-type": job.appIconExtension === "png" ? "image/png" : "image/jpeg", "cache-control": "no-store" } });
  }

  if (request.method === "PATCH" && suffix === "/status") {
    const update = await request.json();
    const allowed = new Set(["queued", "running", "succeeded", "failed"]);
    if (update.status && !allowed.has(update.status)) return json({ error: "Invalid status." }, 400);
    if (update.status) job.status = update.status;
    if (update.logs) job.logs = String(update.logs).slice(-20000);
    if (update.versionName) job.versionName = String(update.versionName);
    if (Number.isSafeInteger(update.versionCode)) job.versionCode = update.versionCode;
    job.updatedAt = new Date().toISOString();
    await writeJob(env, job);
    if (job.status === "failed") {
      await Promise.all([
        env.BUILDS.delete("jobs/" + id + "/source.zip"),
        env.BUILDS.delete("jobs/" + id + "/spec.json"),
        job.launchAssetKey ? env.BUILDS.delete(job.launchAssetKey) : Promise.resolve(),
        job.appIconKey ? env.BUILDS.delete(job.appIconKey) : Promise.resolve()
      ]);
    }
    return json({ ok: true, status: job.status });
  }

  if (request.method === "PUT" && suffix === "/result") {
    const metadataHeader = request.headers.get("X-APK-Metadata") || "";
    let metadata;
    try { metadata = JSON.parse(new TextDecoder().decode(base64UrlToBytes(metadataHeader))); }
    catch { return json({ error: "APK metadata invalid." }, 400); }
    const apk = await request.arrayBuffer();
    if (apk.byteLength < 1024 || apk.byteLength > MAX_APK_BYTES) {
      return json({ error: "APK 1 KiB–24 MiB arasında olmalı (Workers KV sınırı)." }, 413);
    }
    if (!/^[a-f0-9]{64}$/i.test(metadata.sha256 || "")) return json({ error: "APK checksum missing." }, 400);
    if (!/^[a-f0-9]{64}$/i.test(metadata.certificateSha256 || "")) {
      return json({ error: "APK signing certificate fingerprint is missing or invalid." }, 400);
    }
    if (metadata.packageName !== job.packageName || !Number.isSafeInteger(metadata.versionCode) ||
        metadata.versionCode < 1 || !/^\\d+\\.\\d+\\.\\d+$/.test(metadata.versionName || "")) {
      return json({ error: "APK package/version metadata does not match the build job." }, 400);
    }
    const appVersionKey = "apps/" + job.packageHash + "/version.json";
    const previousVersionObject = await env.BUILDS.get(appVersionKey);
    const previousVersion = previousVersionObject ? JSON.parse(previousVersionObject) : null;
    if (previousVersion && metadata.versionCode <= Number(previousVersion.versionCode || 0)) {
      return json({ error: "APK versionCode must be greater than the last stored version." }, 409);
    }
    if (previousVersion?.certificateSha256 &&
        previousVersion.certificateSha256.toLowerCase() !== metadata.certificateSha256.toLowerCase()) {
      return json({ error: "APK signing certificate changed for this package." }, 409);
    }
    const actualDigest = await crypto.subtle.digest("SHA-256", apk);
    const actualSha256 = Array.from(new Uint8Array(actualDigest)).map(value => value.toString(16).padStart(2, "0")).join("");
    if (actualSha256 !== metadata.sha256.toLowerCase()) {
      return json({ error: "APK SHA-256 özeti eşleşmiyor. Dosya saklanmadı." }, 400);
    }

    await env.BUILDS.put("jobs/" + id + "/app-release.apk", apk, { expirationTtl: 7 * 24 * 60 * 60 });
    await env.BUILDS.put(appVersionKey, JSON.stringify({
      versionCode: metadata.versionCode,
      versionName: metadata.versionName,
      certificateSha256: metadata.certificateSha256.toLowerCase()
    }));
    job.status = "succeeded";
    job.versionName = metadata.versionName;
    job.versionCode = metadata.versionCode;
    job.sha256 = metadata.sha256.toLowerCase();
    job.fileName = String(metadata.fileName || "app-release.apk").replace(/[^a-zA-Z0-9._-]/g, "-");
    job.logs = (String(job.logs || "") + "\nAPK imzası doğrulandı ve özel Workers KV alanına yüklendi.\n").slice(-20000);
    await writeJob(env, job);
    await Promise.all([
      env.BUILDS.delete("jobs/" + id + "/source.zip"),
      env.BUILDS.delete("jobs/" + id + "/spec.json"),
      job.launchAssetKey ? env.BUILDS.delete(job.launchAssetKey) : Promise.resolve(),
      job.appIconKey ? env.BUILDS.delete(job.appIconKey) : Promise.resolve()
    ]);
    return json({ ok: true, status: "succeeded", sha256: job.sha256 });
  }

  return json({ error: "Unsupported internal job operation." }, 404);
}

async function internalApp(request, env, packageHash, suffix) {
  if (!validPackageHash(packageHash)) return json({ error: "Invalid package hash." }, 400);

  if (request.method === "GET" && suffix === "/signing") {
    const object = await env.BUILDS.get("apps/" + packageHash + "/signing.json");
    if (!object) return json({ exists: false });
    return json({ exists: true, signing: JSON.parse(object) });
  }

  if (request.method === "PUT" && suffix === "/signing") {
    const current = await env.BUILDS.get("apps/" + packageHash + "/signing.json");
    if (current) return json({ error: "Signing key already exists; refusing to replace it." }, 409);
    const body = await request.json();
    if (typeof body.keystoreBase64 !== "string" || body.keystoreBase64.length < 100 ||
        typeof body.password !== "string" || body.password.length < 32 || body.alias !== "zuno") {
      return json({ error: "Signing key payload is incomplete." }, 400);
    }
    await env.BUILDS.put("apps/" + packageHash + "/signing.json", JSON.stringify({
      keystoreBase64: body.keystoreBase64,
      password: body.password,
      alias: "zuno",
      packageName: String(body.packageName || "")
    }));
    return json({ ok: true });
  }

  if (request.method === "GET" && suffix === "/version") {
    const object = await env.BUILDS.get("apps/" + packageHash + "/version.json");
    return object ? json(JSON.parse(object))
      : json({ versionCode: 0, versionName: "0.0.0", certificateSha256: null });
  }

  if (request.method === "PUT" && suffix === "/version") {
    const body = await request.json();
    if (!Number.isSafeInteger(body.versionCode) || body.versionCode < 1 ||
        typeof body.versionName !== "string" || !/^\d+\.\d+\.\d+$/.test(body.versionName) ||
        !/^[a-f0-9]{64}$/i.test(body.certificateSha256 || "")) {
      return json({ error: "Version or signing metadata invalid." }, 400);
    }
    const current = await env.BUILDS.get("apps/" + packageHash + "/version.json");
    if (current) {
      const previous = JSON.parse(current);
      if (body.versionCode <= Number(previous.versionCode || 0)) return json({ error: "versionCode must increase." }, 409);
      if (previous.certificateSha256 && previous.certificateSha256 !== body.certificateSha256) {
        return json({ error: "Signing certificate changed for this package." }, 409);
      }
    }
    await env.BUILDS.put("apps/" + packageHash + "/version.json", JSON.stringify(body));
    return json({ ok: true });
  }

  return json({ error: "Unsupported internal app operation." }, 404);
}

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    try {
      if (path === "/health" && request.method === "GET") {
        return withCors(await handleHealth(env), cors);
      }

      if (path === "/api/builds" && request.method === "POST") {
        return withCors(await createBuild(request, env), cors);
      }

      const uploadMatch = path.match(/^\/api\/builds\/([0-9a-f-]{36})\/(source|launch-asset|app-icon)$/i);
      if (uploadMatch && request.method === "PUT") {
        return withCors(await uploadBuildFile(request, env, uploadMatch[1], uploadMatch[2]), cors);
      }

      const startMatch = path.match(/^\/api\/builds\/([0-9a-f-]{36})\/start$/i);
      if (startMatch && request.method === "POST") {
        return withCors(await startBuild(request, env, startMatch[1]), cors);
      }

      const downloadMatch = path.match(/^\/api\/builds\/([0-9a-f-]{36})(\/apk)?$/i);
      if (downloadMatch && request.method === "GET") {
        await requirePublicKey(request, env);
        const job = await readJob(env, downloadMatch[1]);
        if (!job) return withCors(json({ error: "Build kaydı bulunamadı." }, 404), cors);
        if (downloadMatch[2]) {
          if (job.status !== "succeeded") return withCors(json({ error: "APK henüz hazır değil." }, 409), cors);
          const apk = await env.BUILDS.get("jobs/" + job.id + "/app-release.apk", "arrayBuffer");
          if (!apk) return withCors(json({ error: "APK dosyası bulunamadı veya saklama süresi doldu." }, 410), cors);
          return withCors(new Response(apk, {
            headers: {
              "content-type": "application/vnd.android.package-archive",
              "content-disposition": 'attachment; filename="' + (job.fileName || "app-release.apk") + '"',
              "cache-control": "no-store",
              "x-apk-sha256": job.sha256 || ""
            }
          }), cors);
        }
        return withCors(json({
          id: job.id,
          status: job.status,
          appName: job.appName,
          packageName: job.packageName,
          versionName: job.versionName,
          versionCode: job.versionCode,
          sha256: job.sha256,
          fileName: job.fileName,
          logs: job.logs,
          downloadUrl: job.status === "succeeded" ? "/api/builds/" + job.id + "/apk" : null,
          createdAt: job.createdAt,
          updatedAt: job.updatedAt
        }), cors);
      }

      if (path.startsWith("/internal/")) {
        await requireActions(request);
        const jobMatch = path.match(/^\/internal\/jobs\/([0-9a-f-]{36})(\/source|\/launch-asset|\/app-icon|\/status|\/result)?$/i);
        if (jobMatch) return await internalJob(request, env, jobMatch[1], jobMatch[2] || "");
        const appMatch = path.match(/^\/internal\/apps\/([0-9a-f]{64})(\/signing|\/version)$/i);
        if (appMatch) return await internalApp(request, env, appMatch[1], appMatch[2]);
        return json({ error: "Internal endpoint not found." }, 404);
      }

      return withCors(json({ error: "Not found." }, 404), cors);
    } catch (error) {
      return withCors(json({ error: error.message || "Builder Worker error." }, error.status || 500), cors);
    }
  }
};
