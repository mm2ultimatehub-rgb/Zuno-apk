import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import worker from "./builder-worker.js";

const jwksUrl = "https://token.actions.githubusercontent.com/.well-known/jwks";
const keyId = "zuno-builder-test-key";
const packageHash = "a".repeat(64);
const packageName = "com.example.test";
const certificateSha256 = "b".repeat(64);
const jobId = "11111111-1111-4111-8111-111111111111";
const originalFetch = globalThis.fetch;
let keyPair;
let publicJwk;

function base64url(value) {
  return Buffer.from(value).toString("base64url");
}

async function makeToken() {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", kid: keyId, typ: "JWT" };
  const claims = {
    iss: "https://token.actions.githubusercontent.com",
    aud: "zuno-apk-builder",
    exp: now + 3600,
    iat: now,
    repository: "mm2ultimatehub-rgb/Zuno-apk",
    ref: "refs/heads/main",
    event_name: "workflow_dispatch",
    workflow_ref: "mm2ultimatehub-rgb/Zuno-apk/.github/workflows/build-user-app.yml@refs/heads/main"
  };
  const input = base64url(JSON.stringify(header)) + "." + base64url(JSON.stringify(claims));
  const signature = await webcrypto.subtle.sign(
    { name: "RSASSA-PKCS1-v1_5" },
    keyPair.privateKey,
    new TextEncoder().encode(input)
  );
  return input + "." + base64url(Buffer.from(signature));
}

function makeStore(options = {}) {
  const values = new Map();
  const writes = [];
  return {
    values,
    writes,
    async get(key, type) {
      const value = values.has(key) ? values.get(key) : null;
      if (value === null || !type) return value;
      if (type === "arrayBuffer" && value instanceof Uint8Array) {
        return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
      }
      return value;
    },
    async put(key, value) {
      writes.push(key);
      if (options.failPutKey === key) throw new Error("simulated KV write failure");
      values.set(key, value instanceof Uint8Array ? new Uint8Array(value) : value);
    },
    async delete(key) {
      values.delete(key);
    }
  };
}

function makeApk() {
  return new Uint8Array(2048).fill(0x5a);
}

async function requestInternal(store, path, method, body, extraHeaders = {}) {
  const token = await makeToken();
  const headers = new Headers({
    Authorization: "Bearer " + token,
    ...extraHeaders
  });
  return worker.fetch(new Request("https://worker.test" + path, {
    method,
    headers,
    body
  }), {
    BUILDS: store,
    BUILDER_ACCESS_KEY: "unused-test-access-key",
    GITHUB_TOKEN: "unused-test-github-token"
  });
}

function seedJob(store, status = "running") {
  store.values.set("jobs/" + jobId + "/job.json", JSON.stringify({
    id: jobId,
    packageHash,
    packageName,
    appName: "Test",
    status,
    logs: "Build started"
  }));
}

function seedVersion(store, versionCode = 4, cert = certificateSha256) {
  store.values.set("apps/" + packageHash + "/version.json", JSON.stringify({
    versionCode,
    versionName: "1.0.4",
    certificateSha256: cert
  }));
}

async function submitResult(store, overrides = {}) {
  const apk = makeApk();
  const metadata = {
    packageName,
    versionName: "1.0.5",
    versionCode: 5,
    certificateSha256,
    sha256: createHash("sha256").update(apk).digest("hex"),
    fileName: "Test-1.0.5.apk",
    ...overrides
  };
  const encoded = base64url(JSON.stringify(metadata));
  return requestInternal(
    store,
    "/internal/jobs/" + jobId + "/result",
    "PUT",
    apk,
    { "Content-Type": "application/vnd.android.package-archive", "X-APK-Metadata": encoded }
  );
}

before(async () => {
  globalThis.crypto = webcrypto;
  keyPair = await webcrypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256"
    },
    true,
    ["sign", "verify"]
  );
  publicJwk = await webcrypto.subtle.exportKey("jwk", keyPair.publicKey);
  publicJwk.kid = keyId;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    if (url === jwksUrl) {
      return new Response(JSON.stringify({ keys: [publicJwk] }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }
    return originalFetch(input, init);
  };
});

after(() => {
  globalThis.fetch = originalFetch;
});

test("stores APK before advancing version and marks the job succeeded", async () => {
  const store = makeStore();
  seedJob(store);
  seedVersion(store);
  const response = await submitResult(store);
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.status, "succeeded");
  assert.ok(store.values.has("jobs/" + jobId + "/app-release.apk"));
  assert.deepEqual(JSON.parse(store.values.get("apps/" + packageHash + "/version.json")), {
    versionCode: 5,
    versionName: "1.0.5",
    certificateSha256
  });
  const apkIndex = store.writes.indexOf("jobs/" + jobId + "/app-release.apk");
  const versionIndex = store.writes.indexOf("apps/" + packageHash + "/version.json");
  assert.ok(apkIndex >= 0 && versionIndex > apkIndex, "APK must be stored before version advances");
  const job = JSON.parse(store.values.get("jobs/" + jobId + "/job.json"));
  assert.equal(job.status, "succeeded");
  assert.equal(job.versionCode, 5);
});

test("rejects non-increasing versionCode without replacing stored APK or version", async () => {
  const store = makeStore();
  seedJob(store);
  seedVersion(store, 5);
  const previousVersion = store.values.get("apps/" + packageHash + "/version.json");
  const response = await submitResult(store);
  assert.equal(response.status, 409);
  assert.equal(store.values.has("jobs/" + jobId + "/app-release.apk"), false);
  assert.equal(store.values.get("apps/" + packageHash + "/version.json"), previousVersion);
});

test("rejects a changed signing certificate without storing APK", async () => {
  const store = makeStore();
  seedJob(store);
  seedVersion(store, 4, "c".repeat(64));
  const response = await submitResult(store);
  assert.equal(response.status, 409);
  assert.equal(store.values.has("jobs/" + jobId + "/app-release.apk"), false);
});

test("does not advance version when APK storage fails", async () => {
  const apkKey = "jobs/" + jobId + "/app-release.apk";
  const store = makeStore({ failPutKey: apkKey });
  seedJob(store);
  seedVersion(store, 4);
  const previousVersion = store.values.get("apps/" + packageHash + "/version.json");
  const response = await submitResult(store);
  assert.equal(response.status, 500);
  assert.equal(store.values.get("apps/" + packageHash + "/version.json"), previousVersion);
  assert.equal(store.values.has(apkKey), false);
});

test("refuses to mark a job succeeded through the generic status endpoint", async () => {
  const store = makeStore();
  seedJob(store);
  const response = await requestInternal(
    store,
    "/internal/jobs/" + jobId + "/status",
    "PATCH",
    JSON.stringify({ status: "succeeded", versionCode: 5, versionName: "1.0.5" }),
    { "Content-Type": "application/json" }
  );
  assert.equal(response.status, 409);
  assert.equal(JSON.parse(store.values.get("jobs/" + jobId + "/job.json")).status, "running");
});

test("does not allow version state to be written without an accepted APK", async () => {
  const store = makeStore();
  seedJob(store);
  const response = await requestInternal(
    store,
    "/internal/apps/" + packageHash + "/version",
    "PUT",
    JSON.stringify({ versionCode: 5, versionName: "1.0.5", certificateSha256 }),
    { "Content-Type": "application/json" }
  );
  assert.equal(response.status, 404);
  assert.equal(store.values.has("apps/" + packageHash + "/version.json"), false);
});
