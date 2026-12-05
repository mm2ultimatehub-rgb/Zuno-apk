import { mkdir, copyFile } from "node:fs/promises";

const files = ["index.html", "manifest.webmanifest", "icon.svg", "sw.js"];
await mkdir("www", { recursive: true });
for (const file of files) {
  await copyFile(file, `www/${file}`);
}
const capacitorRuntime = "node_modules/@capacitor/core/dist/capacitor.js";
await copyFile(capacitorRuntime, "www/capacitor.js");
console.log("Prepared ZUNO web assets and the local Capacitor bridge runtime.");
