# ZUNO User APK Builder — GitHub Actions edition

The public web UI does not run Gradle in the browser and does not embed a GitHub token. A small Cloudflare Worker authenticates the owner, streams project files into a private Workers KV namespace and dispatches the repository workflow. GitHub Actions creates the Android Release APK on an ephemeral runner.

## Components

- `cloudflare/builder-worker.js`: authenticated upload/status/download API and GitHub Actions dispatcher.
- `.github/workflows/build-user-app.yml`: isolated Android SDK / Gradle build runner.
- `scripts/build-user-app.mjs`: secure ZIP extraction, Capacitor project generation, per-app signing, APK validation and result upload.
- `builder-api/build-config.mjs`: permission, launch-screen and automatic version configuration helpers.

## One-time setup

1. Enable Workers KV in the Cloudflare Dashboard and use the already-created private namespace `ZUNO APK Builder` (ID `65bba361cf5b4ad59756065a47899e59`).
2. Deploy `cloudflare/builder-worker.js` as `zuno-apk-builder` and bind the namespace as Workers KV binding `BUILDS`.
3. Add Worker secrets:
   - `GITHUB_TOKEN`: fine-grained GitHub token scoped only to `mm2ultimatehub-rgb/Zuno-apk`, with Actions read/write.
   - `BUILDER_ACCESS_KEY`: a long random access key used by the private build UI.
4. Enable the Worker's `workers.dev` subdomain.
5. The build UI uses `https://zuno-apk-builder.mm2ultimatehub.workers.dev`; enter the Builder access key once in the advanced build settings.

The GitHub token is kept in the Worker and never sent to the browser. The Worker validates GitHub Actions OIDC tokens for the exact repository, main branch and `build-user-app.yml` workflow before allowing the runner to access uploaded files or signing keys.

## Upload and storage

Project ZIPs are streamed to Workers KV through separate requests rather than embedded as base64 or placed in a public GitHub Release. The source archive must be at most 20 MiB; extracted content is capped at 160 MB and 2,000 files. ZIP traversal paths and symlinks are rejected. Source ZIP and optional launch assets are removed from Workers KV after a successful or failed build. APK results are private and require the Builder access key to download.

The namespace also holds version counters and app-specific PKCS#12 keystores. Each Android package ID gets a different signing key; the key is reused for every later build with that package ID. Preserve this namespace and keep an independent secure backup of the signing objects. Deleting it can make installed apps impossible to update with a compatible signature.

## GitHub Actions

The `Build user Android APK` workflow is started with `workflow_dispatch`. It requests a GitHub-issued OIDC token at runtime and uses it only to call the Worker. The workflow requires `id-token: write`; no GitHub PAT or private signing key is stored in the workflow file or exposed to the browser.

Per-package concurrency serializes builds so versionCode allocation and signing-key creation cannot race. Version code starts at 1 and increments only after a successful APK verification. Version name starts at `1.0.0` and increments its patch number.

## Supported source projects

A ZIP must contain a ready-to-serve `index.html` at its root or in a top-level `dist/`, `build/` or `www/` folder. For React/Vite projects, upload the production `dist/` output. This first Actions builder does not execute arbitrary user `npm install` scripts or compile raw framework source code.

The builder supports optional PNG/JPG launcher icons, selected Android manifest permissions, and the in-app opening experience (brand animation, local image/video, YouTube, Vimeo or direct launch). Declaring a permission does not implement the feature or request its runtime permission; app code must do that. YouTube/Vimeo require internet access and embed permission from the video owner.

## Troubleshooting

- `Private Workers KV storage is not bound`: check the Worker's `BUILDS` KV binding.
- `GITHUB_TOKEN is not configured`: add a repository-scoped fine-grained token as a Worker secret.
- `Builder access key`: this key belongs in the app's advanced build settings only; never add it to committed HTML.
- Build status and logs are stored in the private Workers KV job metadata; the APK download endpoint checks the same Builder key.
