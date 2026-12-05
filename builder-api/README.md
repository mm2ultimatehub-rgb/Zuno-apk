# ZUNO APK Builder API

This service converts a ZIP containing a ready-to-serve web app into an Android Release APK. It supports static HTML/CSS/JavaScript and prebuilt framework output (for example, a Vite `dist/` directory). It does not run arbitrary npm scripts or install dependencies from user projects.

## Runtime and deployment

- Node.js 22, Java 17, Android SDK platform 35 / build-tools 35.0.0.
- Dockerfile: `builder-api/Dockerfile`.
- Set `BUILD_API_KEY` to a long random bearer token.
- By default, CORS allows `https://mm2ultimatehub-rgb.github.io`. Add `https://localhost` to `ALLOWED_ORIGINS` for the Capacitor app. Use an exact origin allowlist; never use `*` in production.
- Mount a persistent disk at `BUILD_DATA_DIR`. It stores queued build outputs, version counters, and per-application signing keys.

The Builder API is a separate service from GitHub Pages. Deploy the Dockerfile as a Render web service with enough memory for Gradle (4 GB or more recommended) and a persistent disk. The service is not usable from the web interface until the administrator has configured its URL and API key.

## Per-app Release signing

The service creates a dedicated random Android Release keystore for each package ID at its first successful build setup, then reuses that same key for later builds of the same package ID. Keystore files are stored under `BUILD_DATA_DIR/signing-keys/`; their private passwords are kept in `signing-keys.json` with restrictive file permissions. They are never sent to the browser or included in the APK.

**Keep the persistent disk and back it up securely.** Losing an app's keystore means the service cannot sign a compatible update for the already-installed app. A replacement key produces an Android signature mismatch. The builder uses a different key for each package, so separate apps do not share one signing certificate.

## Source ZIP requirements

Send a ZIP with an `index.html` at its root, or inside a top-level `dist/`, `build/`, or `www/` directory. The same static output may be placed inside one enclosing folder. React/Vite source files such as `src/` and `package.json` are not compiled by this first version; build the project first and ZIP its production `dist/` output.

ZIP extraction rejects absolute paths, parent traversal, symlinks, oversized archives and excessive file counts. Uploaded projects are treated as untrusted web content and run inside Android WebView.

## API

All endpoints except `GET /health` require `Authorization: Bearer <BUILD_API_KEY>`.

### Submit

Send multipart form data to `POST /api/builds`:

- `projectZip`: required source ZIP.
- `appName`: required app display name.
- `packageName`: required Android package ID such as `com.example.myapp`.
- `buildConfig`: JSON configuration described below.
- `launchAsset`: optional image/video file for the app's opening experience.
- `appIcon`: optional PNG/JPG launcher icon.
- Build profile is Release; version name and version code are assigned automatically.

A successful request returns HTTP 202 with a build ID plus the automatic `versionName` and `versionCode`. Poll `GET /api/builds/:id` until status is `succeeded` or `failed`. Download a successful APK from `GET /api/builds/:id/apk`.

### Build configuration

Example with camera, microphone, precise location and a bundled startup video:

```json
{
  "permissions": ["CAMERA", "MICROPHONE", "LOCATION_PRECISE", "NOTIFICATIONS"],
  "launch": {
    "mode": "video",
    "asset": "zuno-launch-asset.mp4"
  }
}
```

Supported permissions:

- `CAMERA`
- `MICROPHONE`
- `LOCATION_APPROXIMATE`
- `LOCATION_PRECISE` (also adds approximate location)
- `NOTIFICATIONS`
- `PHOTOS`
- `VIDEOS`
- `AUDIO_FILES`
- `VIBRATE`

Internet and network-state permissions are added automatically. Manifest declarations do not implement a feature by themselves: the app's own code must use the relevant Android/WebView API and request runtime permission when Android requires it.

Supported opening experiences:

- `brand`: ZUNO-generated animated welcome screen using the app name.
- `image`: bundled PNG/JPG/WebP.
- `video`: bundled MP4/WebM, muted autoplay with an “Atla” button.
- `youtube`: embedded YouTube video URL.
- `vimeo`: embedded Vimeo video URL.
- `none`: open the app directly without an in-app welcome screen.

YouTube and Vimeo require an internet connection and the video owner's embed settings must allow playback. Providers may block autoplay or embedding. Users must have the rights to use uploaded and embedded media. The opening experience runs inside the app after the Android system launch screen; it does not replace the OS-controlled splash screen.

### Automatic versions

Version code starts at 1 for each package ID and increments after each successful build. Version name starts at `1.0.0` and increments its patch number on later successful builds. The state is persisted under `BUILD_DATA_DIR/versions.json`.

## Operational limits

The service runs one Gradle build at a time. Active job state is held in process memory; a process restart can make queued or completed temporary build downloads unavailable. The persistent disk must not be deleted or recreated because it holds app signing keys. Keep CORS restricted to the exact app origin. Render's free instance is not suitable for Android Gradle builds.
