# ZUNO APK Builder API

This service converts a ZIP exported from the ZUNO workspace into a native Capacitor Android APK. It is separate from the existing workflow that packages the ZUNO workspace itself.

## Runtime

- Node.js 22, Java 17, Android SDK platform 35 / build-tools 35.0.0.
- Dockerfile: `builder-api/Dockerfile`.
- Set `BUILD_API_KEY` to a long random bearer token.
- By default, CORS allows only `https://mm2ultimatehub-rgb.github.io`. Set `ALLOWED_ORIGINS` to a comma-separated exact allowlist when deploying elsewhere (for a Capacitor Android WebView, include `https://localhost` if that is its origin). Avoid `*` in production.
- Set `BUILD_DATA_DIR` to a persistent disk path in production. The default temporary directory is ephemeral.

## Release signing

For Release builds, set all four environment variables using the same keystore and certificate used by the installed ZUNO APK:

- `ZUNO_KEYSTORE_BASE64`
- `ZUNO_KEYSTORE_PASSWORD`
- `ZUNO_KEY_ALIAS`
- `ZUNO_KEY_PASSWORD`

Copy these values securely from the existing GitHub Actions secrets into the service's secret environment settings. Do not commit them, put them in the browser, or paste them into chat. A missing signing configuration rejects Release requests. Debug builds use the generated debug certificate and cannot update a Release-signed installation.

## API

All endpoints except `GET /health` require `Authorization: Bearer <BUILD_API_KEY>`.

### Submit

Send multipart form data to `POST /api/builds`:

- `projectZip`: ZIP archive exported by ZUNO.
- `appName`
- `packageName`
- `versionName`
- `versionCode`
- `profile`: `debug` or `release`.

A successful request returns HTTP 202 with a build ID. Poll `GET /api/builds/:id` until status is `succeeded` or `failed`. Download a successful APK from `GET /api/builds/:id/apk`.

ZIP extraction rejects absolute paths, parent traversal, symlinks, oversized archives and excessive file counts. Uploaded projects are treated as untrusted web content and run inside Android WebView; do not use this service for unknown or malicious source.

## Operational limits

The service stores successful package version codes and signer certificate fingerprints in `versions.json` under `BUILD_DATA_DIR`, so this directory must be mounted to persistent storage to preserve update continuity across restarts. Active job state remains in process memory; a process restart loses queued/running job state and can make existing artifacts unreachable. The first implementation runs one build at a time. For reliable production usage, deploy with a persistent disk and sufficient memory for Gradle (recommended 4 GB or more), and restrict CORS to the exact app origin. Render's free instance is not suitable for Android Gradle builds. Set a paid plan only after reviewing its current price in Render.
