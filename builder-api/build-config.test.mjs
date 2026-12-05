import test from "node:test";
import assert from "node:assert/strict";
import {
  validateBuildConfig,
  nextBuildVersion,
  permissionManifestLines,
  createLaunchScript
} from "./build-config.mjs";

test("validates the standard branded launch and selected permissions", () => {
  const config = validateBuildConfig({
    permissions: ["CAMERA", "MICROPHONE", "LOCATION_PRECISE"],
    launch: { mode: "brand" }
  });
  assert.deepEqual(config.permissions, ["CAMERA", "MICROPHONE", "LOCATION_PRECISE"]);
  assert.equal(config.launch.mode, "brand");
  assert.equal(config.launch.durationSeconds, 4);
  const manifest = permissionManifestLines(config.permissions).join("\n");
  assert.match(manifest, /android.permission.CAMERA/);
  assert.match(manifest, /android.permission.RECORD_AUDIO/);
  assert.match(manifest, /android.permission.ACCESS_COARSE_LOCATION/);
  assert.match(manifest, /android.permission.INTERNET/);
});

test("rejects permissions outside the allowlist", () => {
  assert.throws(
    () => validateBuildConfig({ permissions: ["INSTALL_PACKAGES"] }),
    /Desteklenmeyen Android izni/
  );
});

test("validates local image and video launch assets", () => {
  assert.deepEqual(
    validateBuildConfig({ launch: { mode: "video", asset: "zuno-launch-asset.mp4" } }).launch,
    { mode: "video", durationSeconds: 4, asset: "zuno-launch-asset.mp4" }
  );
  assert.throws(
    () => validateBuildConfig({ launch: { mode: "video", asset: "../evil.mp4" } }),
    /dosya adı geçersiz/
  );
  assert.throws(
    () => validateBuildConfig({ launch: { mode: "image", asset: "zuno-launch-asset.mp4" } }),
    /görseli PNG/
  );
});

test("normalizes YouTube and Vimeo links to approved embed hosts", () => {
  assert.equal(
    validateBuildConfig({ launch: { mode: "youtube", url: "https://youtu.be/AbCdEf12345" } }).launch.embedUrl,
    "https://www.youtube-nocookie.com/embed/AbCdEf12345?autoplay=1&mute=1&playsinline=1"
  );
  assert.equal(
    validateBuildConfig({ launch: { mode: "vimeo", url: "https://vimeo.com/123456789" } }).launch.embedUrl,
    "https://player.vimeo.com/video/123456789?autoplay=1&muted=1"
  );
  assert.throws(
    () => validateBuildConfig({ launch: { mode: "youtube", url: "https://evil.example/watch?v=AbCdEf12345" } }),
    /youtube.com/
  );
});

test("increments versionName and versionCode automatically", () => {
  assert.deepEqual(nextBuildVersion({}), { versionCode: 1, versionName: "1.0.0" });
  assert.deepEqual(nextBuildVersion({ versionCode: 7, versionName: "1.2.9" }), {
    versionCode: 8, versionName: "1.2.10"
  });
  assert.deepEqual(nextBuildVersion(12), { versionCode: 13, versionName: "1.0.1" });
});

test("builds a launch overlay script safely and leaves no overlay for none mode", () => {
  assert.equal(createLaunchScript({ mode: "none" }, "Example"), null);
  const script = createLaunchScript({ mode: "brand" }, "App </script>");
  assert.match(script, /zuno-launch-host/);
  assert.match(script, /DOMContentLoaded/);
  assert.doesNotMatch(script, /App <\/script>/);
});

test("validates a bounded splash duration and automatically closes image launches", () => {
  assert.equal(validateBuildConfig({ launch: { mode: "image", asset: "zuno-launch-asset.png", durationSeconds: 6 } }).launch.durationSeconds, 6);
  assert.throws(() => validateBuildConfig({ launch: { mode: "brand", durationSeconds: 99 } }), /2 ile 15 saniye/);
  const script = createLaunchScript({ mode: "image", asset: "zuno-launch-asset.png", durationSeconds: 6 }, "Sunset");
  assert.match(script, /config\.durationSeconds \* 1000/);
});
