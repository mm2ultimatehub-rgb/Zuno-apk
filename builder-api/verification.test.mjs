import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeFingerprint,
  extractApkSignerFingerprint,
  extractKeystoreFingerprint,
  parseApkMetadata
} from "./verification.mjs";

const fingerprint = "0123456789abcdef".repeat(4);
const colonFingerprint = fingerprint.match(/.{2}/g).join(":");

test("normalizes signer and keytool SHA-256 fingerprints", () => {
  assert.equal(normalizeFingerprint(colonFingerprint.toUpperCase()), fingerprint);
  assert.equal(
    extractApkSignerFingerprint("Signer #1 certificate SHA-256 digest: " + colonFingerprint),
    fingerprint
  );
  assert.equal(extractKeystoreFingerprint("SHA256: " + colonFingerprint), fingerprint);
});

test("parses package ID and version values from aapt badging output", () => {
  const output = [
    "package: name='com.example.notes' versionCode='42' versionName='2.4.1'",
    "sdkVersion:'23'",
    "targetSdkVersion:'35'"
  ].join("\n");
  assert.deepEqual(parseApkMetadata(output), {
    packageName: "com.example.notes",
    versionCode: 42,
    versionName: "2.4.1"
  });
});

test("rejects missing signature and package metadata", () => {
  assert.equal(extractApkSignerFingerprint("no signer details"), null);
  assert.deepEqual(parseApkMetadata("no package row"), {
    packageName: null,
    versionCode: null,
    versionName: null
  });
});
