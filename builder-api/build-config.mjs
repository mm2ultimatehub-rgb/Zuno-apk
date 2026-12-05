const PERMISSIONS = {
  INTERNET: "android.permission.INTERNET",
  NETWORK: "android.permission.ACCESS_NETWORK_STATE",
  CAMERA: "android.permission.CAMERA",
  MICROPHONE: "android.permission.RECORD_AUDIO",
  LOCATION_APPROXIMATE: "android.permission.ACCESS_COARSE_LOCATION",
  LOCATION_PRECISE: "android.permission.ACCESS_FINE_LOCATION",
  NOTIFICATIONS: "android.permission.POST_NOTIFICATIONS",
  VIBRATE: "android.permission.VIBRATE",
  PHOTOS: "android.permission.READ_MEDIA_IMAGES",
  VIDEOS: "android.permission.READ_MEDIA_VIDEO",
  AUDIO_FILES: "android.permission.READ_MEDIA_AUDIO"
};

export function validateBuildConfig(input) {
  let parsed = input;
  if (typeof input === "string") {
    try { parsed = input ? JSON.parse(input) : {}; }
    catch { throw new Error("Build ayarları JSON biçiminde okunamadı."); }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Build ayarları geçersiz.");
  }

  const requested = parsed.permissions === undefined ? [] : parsed.permissions;
  if (!Array.isArray(requested)) throw new Error("Android izinleri bir liste olmalı.");
  const permissions = [...new Set(requested.map(value => String(value)))];
  for (const permission of permissions) {
    if (!Object.hasOwn(PERMISSIONS, permission)) {
      throw new Error("Desteklenmeyen Android izni: " + permission);
    }
  }

  const launchInput = parsed.launch && typeof parsed.launch === "object" ? parsed.launch : {};
  const mode = String(launchInput.mode || "brand");
  const supportedModes = new Set(["none", "brand", "image", "video", "youtube", "vimeo"]);
  if (!supportedModes.has(mode)) throw new Error("Açılış türü desteklenmiyor: " + mode);

  const durationSeconds = Number(launchInput.durationSeconds ?? 4);
  if (!Number.isInteger(durationSeconds) || durationSeconds < 2 || durationSeconds > 15) {
    throw new Error("Açılış ekranı süresi 2 ile 15 saniye arasında olmalı.");
  }
  const launch = { mode, durationSeconds };
  if (mode === "image" || mode === "video") {
    const asset = String(launchInput.asset || "");
    if (!/^zuno-launch-asset\.(png|jpe?g|webp|mp4|webm)$/i.test(asset)) {
      throw new Error("Açılış görseli/video dosya adı geçersiz.");
    }
    const ext = asset.split(".").pop().toLowerCase();
    if (mode === "image" && !["png", "jpg", "jpeg", "webp"].includes(ext)) {
      throw new Error("Açılış görseli PNG, JPG veya WebP olmalı.");
    }
    if (mode === "video" && !["mp4", "webm"].includes(ext)) {
      throw new Error("Açılış videosu MP4 veya WebM olmalı.");
    }
    launch.asset = asset;
  }

  if (mode === "youtube" || mode === "vimeo") {
    let url;
    try { url = new URL(String(launchInput.url || "")); }
    catch { throw new Error("Video bağlantısı geçerli bir HTTPS adresi olmalı."); }
    if (url.protocol !== "https:") throw new Error("Video bağlantısı HTTPS kullanmalı.");

    if (mode === "youtube") {
      const host = url.hostname.toLowerCase();
      if (!["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be", "www.youtube-nocookie.com"].includes(host)) {
        throw new Error("YouTube modu için youtube.com veya youtu.be bağlantısı gir.");
      }
      const id = host.includes("youtu.be")
        ? url.pathname.split("/").filter(Boolean)[0]
        : (url.searchParams.get("v") || url.pathname.match(/\/(?:embed|shorts)\/([^/?]+)/)?.[1]);
      if (!id || !/^[A-Za-z0-9_-]{6,20}$/.test(id)) throw new Error("YouTube video kimliği okunamadı.");
      launch.embedUrl = "https://www.youtube-nocookie.com/embed/" + id + "?autoplay=1&mute=1&playsinline=1";
    } else {
      const host = url.hostname.toLowerCase();
      if (!["vimeo.com", "www.vimeo.com", "player.vimeo.com"].includes(host)) {
        throw new Error("Vimeo modu için vimeo.com bağlantısı gir.");
      }
      const id = url.pathname.match(/\/(?:video\/)?(\d+)/)?.[1];
      if (!id) throw new Error("Vimeo video kimliği okunamadı.");
      launch.embedUrl = "https://player.vimeo.com/video/" + id + "?autoplay=1&muted=1";
    }
  }

  return { permissions, launch };
}

export function nextBuildVersion(previous = {}) {
  const previousCode = typeof previous === "number" ? previous : Number(previous?.versionCode || 0);
  const hasPrevious = Number.isSafeInteger(previousCode) && previousCode > 0;
  const versionCode = hasPrevious ? previousCode + 1 : 1;
  if (!hasPrevious) return { versionCode, versionName: "1.0.0" };
  const source = typeof previous === "object" && typeof previous?.versionName === "string"
    ? previous.versionName
    : "1.0.0";
  const match = source.match(/^(\d+)\.(\d+)\.(\d+)$/);
  const versionName = match
    ? match[1] + "." + match[2] + "." + (Number(match[3]) + 1)
    : "1.0.0";
  return { versionCode, versionName };
}

export function permissionManifestLines(permissions = []) {
  const names = [...new Set(permissions.map(key => PERMISSIONS[key]).filter(Boolean))];
  if (permissions.includes("LOCATION_PRECISE") && !names.includes(PERMISSIONS.LOCATION_APPROXIMATE)) names.push(PERMISSIONS.LOCATION_APPROXIMATE);
  if (!names.includes(PERMISSIONS.INTERNET)) names.push(PERMISSIONS.INTERNET);
  if (!names.includes(PERMISSIONS.NETWORK)) names.push(PERMISSIONS.NETWORK);
  const mediaSelected = permissions.some(key => ["PHOTOS", "VIDEOS", "AUDIO_FILES"].includes(key));
  const lines = names.map(name => '<uses-permission android:name="' + name + '" />');
  if (mediaSelected) lines.push('<uses-permission android:name="android.permission.READ_EXTERNAL_STORAGE" android:maxSdkVersion="32" />');
  return lines;
}

export function createLaunchScript(launch, appName) {
  if (!launch || launch.mode === "none") return null;
  const config = JSON.stringify({
    mode: launch.mode,
    asset: launch.asset || "",
    embedUrl: launch.embedUrl || "",
    appName: String(appName || "My App").slice(0, 70),
    durationSeconds: Number.isInteger(launch.durationSeconds) ? launch.durationSeconds : 4
  }).replace(/</g, "\\u003c");

  return [
    "(function(){",
    "const config = " + config + ";",
    "const mount = function(){",
    '  if (!document.body || document.getElementById("zuno-launch-host")) return;',
    '  const host = document.createElement("div");',
    '  host.id = "zuno-launch-host";',
    '  host.style.cssText = "position:fixed;inset:0;z-index:2147483000";',
    '  const shadow = host.attachShadow({mode:"open"});',
    '  const style = document.createElement("style");',
    "  style.textContent = [",
    '    ":host{all:initial}",',
    '    ".screen{position:fixed;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:22px;padding:28px;box-sizing:border-box;background:radial-gradient(ellipse at 50% 35%,#294548 0%,#101c20 58%,#070c0e 100%);color:#f2ffff;font:500 16px system-ui,sans-serif;overflow:hidden}",',
    '    ".screen:before,.screen:after{content:\\"\\";position:absolute;width:70vw;height:70vw;border:1px solid rgba(163,240,240,.15);border-radius:50%;animation:orbit 8s linear infinite}",',
    '    ".screen:after{width:90vw;height:90vw;animation-duration:13s;animation-direction:reverse}",',
    '    ".logo{display:grid;place-items:center;width:82px;height:82px;border:1px solid rgba(163,240,240,.5);border-radius:27px;background:linear-gradient(145deg,rgba(163,240,240,.3),rgba(255,255,255,.05));box-shadow:0 15px 65px rgba(0,0,0,.35),inset 0 1px 1px rgba(255,255,255,.22);font-size:38px;font-weight:700;z-index:1}",',
    '    ".name{z-index:1;font-size:clamp(22px,5vw,30px);letter-spacing:.04em;text-align:center}",',
    '    ".media{position:relative;z-index:1;width:min(92vw,780px);max-height:72vh;object-fit:contain;border-radius:18px;box-shadow:0 18px 60px rgba(0,0,0,.45)}",',
    '    "iframe{position:relative;z-index:1;width:min(92vw,900px);aspect-ratio:16/9;border:0;border-radius:16px;background:#000}",',
    '    ".skip{position:relative;z-index:2;margin-top:8px;padding:12px 22px;border:1px solid rgba(255,255,255,.22);border-radius:999px;background:rgba(255,255,255,.1);color:inherit;font:inherit}",',
    '    "@keyframes orbit{to{transform:rotate(360deg)}}",',
    '    "@media(prefers-reduced-motion:reduce){.screen:before,.screen:after{animation:none}}"',
    '  ].join("");',
    '  const screen = document.createElement("div");',
    '  screen.className = "screen";',
    '  const remove = function(){ host.remove(); };',
    '  if (config.mode === "brand") {',
    '    const logo = document.createElement("div");',
    '    logo.className = "logo";',
    '    logo.textContent = (config.appName.trim()[0] || "A").toUpperCase();',
    '    const name = document.createElement("div");',
    '    name.className = "name";',
    '    name.textContent = config.appName;',
    '    screen.append(logo, name);',
    '  } else if (config.mode === "image" || config.mode === "video") {',
    '    const media = document.createElement(config.mode === "image" ? "img" : "video");',
    '    media.className = "media";',
    '    media.src = config.asset;',
    '    if (config.mode === "video") {',
    '      media.autoplay = true; media.muted = true; media.playsInline = true; media.controls = true;',
    '      media.addEventListener("ended", remove, {once:true});',
    '      media.addEventListener("error", function(){ setTimeout(remove, 2500); }, {once:true});',
    '    }',
    '    screen.append(media);',
    '  } else {',
    '    const frame = document.createElement("iframe");',
    '    frame.src = config.embedUrl;',
    '    frame.title = config.appName + " açılış videosu";',
    '    frame.allow = "autoplay; encrypted-media; picture-in-picture; fullscreen";',
    '    frame.allowFullscreen = true;',
    '    screen.append(frame);',
    '  }',
    '  const skip = document.createElement("button");',
    '  skip.className = "skip"; skip.type = "button"; skip.textContent = "Atla";',
    '  skip.addEventListener("click", remove, {once:true});',
    '  screen.append(skip); shadow.append(style, screen); document.body.append(host);',
    '  if (config.mode === "brand" || config.mode === "image" || config.mode === "youtube" || config.mode === "vimeo") setTimeout(remove, config.durationSeconds * 1000);',
    '};',
    'if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount, {once:true}); else mount();',
    '})();'
  ].join("\\n");
}
