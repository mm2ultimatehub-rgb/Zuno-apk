import { access, readFile } from "node:fs/promises";

const checks = [
  ["android/app/src/main/java/com/mm2ultimatehub/zunoapk/ZunoUpdaterPlugin.java", /class ZunoUpdaterPlugin/],
  ["android/app/src/main/java/com/mm2ultimatehub/zunoapk/MainActivity.java", /registerPlugin\\(ZunoUpdaterPlugin\\.class\\)/],
  ["android/app/src/main/AndroidManifest.xml", /REQUEST_INSTALL_PACKAGES/],
  ["www/capacitor.js", null],
  ["www/index.html", /src=["']\\.\\/capacitor\\.js["']/]
];

for (const [file, pattern] of checks) {
  await access(file);
  if (pattern) {
    const content = await readFile(file, "utf8");
    if (!pattern.test(content)) throw new Error("Native updater check failed: " + file);
  }
}
console.log("Native updater source, registration, permission and Capacitor runtime are present.");
