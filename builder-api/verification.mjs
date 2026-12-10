export function normalizeFingerprint(value) {
  return String(value || "").replace(/[^a-f0-9]/gi, "").toLowerCase();
}

export function extractApkSignerFingerprint(output) {
  const match = String(output || "").match(
    /Signer #1 certificate SHA-256 digest:\s*([a-f0-9:]{64,95})/i
  );
  return match ? normalizeFingerprint(match[1]) : null;
}

export function extractKeystoreFingerprint(output) {
  const match = String(output || "").match(/SHA256:\s*([a-f0-9:]{64,95})/i);
  return match ? normalizeFingerprint(match[1]) : null;
}

export function parseApkMetadata(output) {
  const line = String(output || "").split(/\r?\n/).find(value => value.startsWith("package:")) || "";
  const packageName = (line.match(/name='([^']+)'/) || [])[1] || null;
  const versionCodeText = (line.match(/versionCode='([^']+)'/) || [])[1];
  const parsedVersionCode = versionCodeText && /^[1-9][0-9]*$/.test(versionCodeText)
    ? Number(versionCodeText)
    : null;
  const versionCode = Number.isSafeInteger(parsedVersionCode) ? parsedVersionCode : null;
  const versionName = (line.match(/versionName='([^']+)'/) || [])[1] || null;
  return {
    packageName,
    versionCode,
    versionName
  };
}
