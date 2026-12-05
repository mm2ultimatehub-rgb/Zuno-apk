import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const appId = "com.mm2ultimatehub.zunoapk";
const packageDirectory = path.join("android", "app", "src", "main", "java", ...appId.split("."));
const pluginDestination = path.join(packageDirectory, "ZunoUpdaterPlugin.java");
const pluginSource = path.join("native", "android", "ZunoUpdaterPlugin.java");
const activityPath = path.join(packageDirectory, "MainActivity.java");
const manifestPath = path.join("android", "app", "src", "main", "AndroidManifest.xml");

await mkdir(packageDirectory, { recursive: true });
await copyFile(pluginSource, pluginDestination);

const currentActivity = await readFile(activityPath, "utf8");
if (!currentActivity.includes("extends BridgeActivity")) {
  throw new Error("Capacitor MainActivity şablonu beklenenden farklı; native updater kaydedilmedi.");
}

const activity = `package ${appId};

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(ZunoUpdaterPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
`;
await writeFile(activityPath, activity, "utf8");

let manifest = await readFile(manifestPath, "utf8");
const permission = '<uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />';
if (!manifest.includes(permission)) {
  const applicationTag = manifest.indexOf("<application");
  if (applicationTag < 0) {
    throw new Error("AndroidManifest.xml içinde application etiketi bulunamadı.");
  }
  manifest = manifest.slice(0, applicationTag)
    + "    " + permission + "\\n    "
    + manifest.slice(applicationTag);
  await writeFile(manifestPath, manifest, "utf8");
}

console.log("Registered ZunoUpdater native plugin and install permission.");
