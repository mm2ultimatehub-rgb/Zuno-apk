import { access, readFile } from "node:fs/promises";
import { Script } from "node:vm";

const pluginPath = "android/app/src/main/java/com/mm2ultimatehub/zunoapk/ZunoUpdaterPlugin.java";
const activityPath = "android/app/src/main/java/com/mm2ultimatehub/zunoapk/MainActivity.java";
const manifestPath = "android/app/src/main/AndroidManifest.xml";
const webPath = "www/index.html";
const expectedVersion = process.env.VERSION_NAME || "";
const [packageJson, lockJson, workflow] = await Promise.all([
  readFile("package.json", "utf8").then(JSON.parse),
  readFile("package-lock.json", "utf8").then(JSON.parse),
  readFile(".github/workflows/build-android.yml", "utf8")
]);
if (!Number.isInteger(lockJson.lockfileVersion) || lockJson.lockfileVersion < 3) {
  throw new Error("A modern npm lockfile (lockfileVersion >= 3) is required.");
}
const lockedRoot = lockJson.packages?.[""];
if (!lockedRoot) throw new Error("package-lock.json is missing its root package metadata.");
for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
  const declared = packageJson[section] || {};
  const locked = lockedRoot[section] || {};
  if (JSON.stringify(Object.entries(declared).sort()) !== JSON.stringify(Object.entries(locked).sort())) {
    throw new Error("package-lock.json does not match package.json " + section + ".");
  }
}
const usesNpmCi = workflow.split(/\r?\n/).some((line) => /^\s*npm\s+ci(?:\s|$)/.test(line));
if (!usesNpmCi) {
  throw new Error("Android Release workflow must contain an executable npm ci command.");
}
if (!/^0\.2\.\d+$/.test(expectedVersion)) {
  throw new Error("VERSION_NAME must be stamped from the current GitHub Actions run number.");
}

for (const file of [pluginPath, activityPath, manifestPath, "www/capacitor.js", webPath]) {
  await access(file);
}

const [plugin, activity, manifest, html] = await Promise.all([
  readFile(pluginPath, "utf8"),
  readFile(activityPath, "utf8"),
  readFile(manifestPath, "utf8"),
  readFile(webPath, "utf8")
]);

const inlineScripts = [...html.matchAll(/<script\\b([^>]*)>([\\s\\S]*?)<\\/script\\s*>/gi)]
  .filter((match) => !/\\bsrc\\s*=/.test(match[1]) && match[2].trim());
if (inlineScripts.length === 0) throw new Error("No inline application JavaScript was found to validate.");
for (let index = 0; index < inlineScripts.length; index += 1) {
  const attributes = inlineScripts[index][1];
  if (/type\\s*=\\s*["'](?:application\\/json|importmap)["']/i.test(attributes)) continue;
  if (/type\\s*=\\s*["']module["']/i.test(attributes)) {
    throw new Error("Inline JavaScript modules are not supported by the current syntax verifier.");
  }
  try {
    new Script(inlineScripts[index][2], { filename: webPath + ":inline-" + (index + 1) });
  } catch (error) {
    throw new Error("Inline JavaScript " + (index + 1) + " has a syntax error: " + error.message);
  }
}
if (!html.includes("async function inspectZunoProjectArchive(blob)")) {
  throw new Error("APK source archive preflight checker is missing.");
}
if (!html.includes("const preflight = await inspectZunoProjectArchive(projectBlob)")) {
  throw new Error("APK source archive preflight is not run before build dispatch.");
}
if (!html.includes("Açılmış toplam dosya boyutu 160 MiB sınırını aşıyor.")) {
  throw new Error("APK preflight does not enforce the extracted source size limit.");
}

if (!plugin.includes("class ZunoUpdaterPlugin")) throw new Error("ZunoUpdater plugin class is missing.");
if (!plugin.includes("OFFICIAL_RELEASE_APK_PATH.matcher(path).matches()")) throw new Error("Native updater does not enforce the exact official Release APK path.");
if (!plugin.includes("uri.getUserInfo() != null") || !plugin.includes("uri.getQuery() != null") || !plugin.includes("uri.getFragment() != null")) throw new Error("Native updater URL authority/query validation is incomplete.");
if (!plugin.includes("expectedSha256.equalsIgnoreCase(actualSha256)")) throw new Error("Native updater does not verify the downloaded APK SHA-256 digest.");
if (!plugin.includes("verifyDownloadedUpdate(apkUri)")) throw new Error("Native updater does not inspect the APK package before opening Android's installer.");
if (!plugin.includes("getPackageArchiveInfo(") || !plugin.includes("candidate.packageName")) throw new Error("Native updater does not verify the downloaded APK package ID.");
if (!plugin.includes("candidateVersionCode <= installedVersionCode")) throw new Error("Native updater does not reject same-version or downgraded APKs.");
if (!plugin.includes("signerFingerprints(candidate).equals(signerFingerprints(installed))")) throw new Error("Native updater does not enforce signing-certificate continuity on the device.");
if (!plugin.includes("getUriForDownloadedFile(idValue)")) throw new Error("Native updater does not require a completed DownloadManager APK.");
if (!html.includes("function isOfficialZunoReleaseApk(release, asset)")) throw new Error("Web updater is missing official Release asset validation.");
if (!html.includes("asset.name==='app-release.apk'&&asset.state==='uploaded'")) throw new Error("Web updater does not select only app-release.apk.");
if (!html.includes("isOfficialZunoReleaseApk(release,apk)")) throw new Error("Web updater does not validate the GitHub download URL.");
if (!html.includes("const savedTag=localStorage.getItem('zunoApkUpdateTag')")) throw new Error("Updater does not bind a persisted DownloadManager ID to a specific Release tag.");
if (!html.includes("if(savedTag!==(release?.tag_name||'')){zunoUpdateDownloadId=null;localStorage.removeItem('zunoApkUpdateDownloadId');localStorage.setItem('zunoApkUpdateTag',release?.tag_name||'')}")) throw new Error("Updater does not discard a stale download ID when the latest Release changes.");
if (!html.includes("installApk({downloadId:zunoUpdateDownloadId,sha256:apk.digest})")) throw new Error("Updater does not pass the current Release asset digest into native installation verification.");
if (!activity.includes("registerPlugin(ZunoUpdaterPlugin.class)")) throw new Error("ZunoUpdater was not registered.");
if (!manifest.includes("REQUEST_INSTALL_PACKAGES")) throw new Error("APK install permission is missing.");
if (!html.includes('src="./capacitor.js"')) throw new Error("Capacitor runtime was not added to the native web bundle.");

const versionMeta = html.match(/<meta\s+name="zuno-app-version"\s+content="([^"]+)"/i);
if (!versionMeta || versionMeta[1] !== expectedVersion) {
  throw new Error("Native web bundle version does not match this Actions run: expected "
    + expectedVersion + ", got " + (versionMeta ? versionMeta[1] : "missing"));
}
const versionParts = expectedVersion.split(".").map(Number);
const expectedVersionCode = 1000 + versionParts[2];
if (!Number.isSafeInteger(expectedVersionCode) || expectedVersionCode <= 1000) {
  throw new Error("Derived Android versionCode is invalid.");
}
console.log("Verified version stamp: " + expectedVersion + " (expected Android versionCode " + expectedVersionCode + ").");

console.log("Native updater source, package ID, versionCode, signing continuity, install permission and runtime wiring are valid.");
