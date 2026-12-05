import { access, readFile } from "node:fs/promises";

const pluginPath = "android/app/src/main/java/com/mm2ultimatehub/zunoapk/ZunoUpdaterPlugin.java";
const activityPath = "android/app/src/main/java/com/mm2ultimatehub/zunoapk/MainActivity.java";
const manifestPath = "android/app/src/main/AndroidManifest.xml";
const webPath = "www/index.html";

for (const file of [pluginPath, activityPath, manifestPath, "www/capacitor.js", webPath]) {
  await access(file);
}

const [plugin, activity, manifest, html] = await Promise.all([
  readFile(pluginPath, "utf8"),
  readFile(activityPath, "utf8"),
  readFile(manifestPath, "utf8"),
  readFile(webPath, "utf8")
]);

if (!plugin.includes("class ZunoUpdaterPlugin")) throw new Error("ZunoUpdater plugin class is missing.");
if (!activity.includes("registerPlugin(ZunoUpdaterPlugin.class)")) throw new Error("ZunoUpdater was not registered.");
if (!manifest.includes("REQUEST_INSTALL_PACKAGES")) throw new Error("APK install permission is missing.");
if (!html.includes('src="./capacitor.js"')) throw new Error("Capacitor runtime was not added to the native web bundle.");

console.log("Native updater source, registration, install permission and runtime wiring are valid.");
