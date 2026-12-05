import { mkdir, copyFile, readFile, writeFile } from "node:fs/promises";

const files = ["index.html", "manifest.webmanifest", "icon.svg", "sw.js"];
await mkdir("www", { recursive: true });
for (const file of files) {
  await copyFile(file, `www/${file}`);
}

const capacitorRuntime = "node_modules/@capacitor/core/dist/capacitor.js";
await copyFile(capacitorRuntime, "www/capacitor.js");

const webEntry = "www/index.html";
let html = await readFile(webEntry, "utf8");
if (!html.includes('src="./capacitor.js"')) {
  if (!html.includes("</head>")) throw new Error("index.html head element is missing.");
  html = html.replace("</head>", '  <script src="./capacitor.js"></script>\n</head>');
  await writeFile(webEntry, html, "utf8");
}

console.log("Prepared ZUNO web assets and the local Capacitor bridge runtime.");
