package com.mm2ultimatehub.zunoapk;

import android.app.DownloadManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.Settings;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.Set;
import java.util.TreeSet;
import java.util.regex.Pattern;

@CapacitorPlugin(name = "ZunoUpdater")
public class ZunoUpdaterPlugin extends Plugin {
    private static final Pattern OFFICIAL_RELEASE_APK_PATH = Pattern.compile(
        "^/mm2ultimatehub-rgb/Zuno-apk/releases/download/zuno-apk-[0-9]+\\.[0-9]+\\.[0-9]+/app-release\\.apk$"
    );

    private DownloadManager downloadManager() {
        return (DownloadManager) getContext().getSystemService(Context.DOWNLOAD_SERVICE);
    }

    @PluginMethod
    public void downloadApk(PluginCall call) {
        String rawUrl = call.getString("url", "");
        String fileName = call.getString("fileName", "zuno-update.apk");
        Uri uri = Uri.parse(rawUrl == null ? "" : rawUrl);
        String host = uri.getHost();
        String path = uri.getPath();

        if (!"https".equalsIgnoreCase(uri.getScheme())
            || !"github.com".equalsIgnoreCase(host)
            || path == null
            || !OFFICIAL_RELEASE_APK_PATH.matcher(path).matches()
            || uri.getPort() != -1
            || uri.getUserInfo() != null
            || uri.getQuery() != null
            || uri.getFragment() != null) {
            call.reject("Yalnızca resmî ZUNO GitHub Release APK bağlantısı indirilebilir.");
            return;
        }

        String safeName = fileName == null ? "zuno-update.apk"
            : fileName.replaceAll("[^A-Za-z0-9._-]", "-");
        if (!safeName.toLowerCase(Locale.ROOT).endsWith(".apk")) {
            safeName += ".apk";
        }
        if (safeName.length() > 100) {
            safeName = safeName.substring(0, 96) + ".apk";
        }

        try {
            DownloadManager.Request request = new DownloadManager.Request(uri)
                .setTitle("ZUNO APK güncellemesi")
                .setDescription("Yeni sürüm indiriliyor")
                .setMimeType("application/vnd.android.package-archive")
                .setNotificationVisibility(
                    DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED
                )
                .setAllowedOverMetered(true)
                .setAllowedOverRoaming(false)
                .setDestinationInExternalFilesDir(
                    getContext(), Environment.DIRECTORY_DOWNLOADS, safeName
                );

            long id = downloadManager().enqueue(request);
            JSObject result = new JSObject();
            result.put("downloadId", id);
            result.put("fileName", safeName);
            call.resolve(result);
        } catch (Exception error) {
            call.reject("APK indirme görevi başlatılamadı: " + error.getMessage(), error);
        }
    }

    @PluginMethod
    public void getDownloadStatus(PluginCall call) {
        Long idValue = call.getLong("downloadId");
        if (idValue == null || idValue <= 0) {
            call.reject("Geçersiz indirme kimliği.");
            return;
        }

        DownloadManager.Query query = new DownloadManager.Query().setFilterById(idValue);
        try (Cursor cursor = downloadManager().query(query)) {
            if (cursor == null || !cursor.moveToFirst()) {
                call.reject("İndirme görevi bulunamadı.");
                return;
            }

            int status = cursor.getInt(
                cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS)
            );
            long downloaded = cursor.getLong(
                cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR)
            );
            long total = cursor.getLong(
                cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_TOTAL_SIZE_BYTES)
            );
            int reason = cursor.getInt(
                cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_REASON)
            );

            String state;
            if (status == DownloadManager.STATUS_SUCCESSFUL) {
                state = "successful";
            } else if (status == DownloadManager.STATUS_FAILED) {
                state = "failed";
            } else if (status == DownloadManager.STATUS_PAUSED) {
                state = "paused";
            } else {
                state = "running";
            }

            JSObject result = new JSObject();
            result.put("status", state);
            result.put("downloadedBytes", downloaded);
            result.put("totalBytes", total);
            result.put("progress", total > 0
                ? Math.max(0, Math.min(100, (int) ((downloaded * 100L) / total)))
                : 0);
            result.put("reason", reason);
            call.resolve(result);
        } catch (Exception error) {
            call.reject("İndirme durumu okunamadı: " + error.getMessage(), error);
        }
    }

    @PluginMethod
    public void installApk(PluginCall call) {
        Long idValue = call.getLong("downloadId");
        String expectedSha256 = call.getString("sha256", "");
        if (idValue == null || idValue <= 0) {
            call.reject("Geçersiz indirme kimliği.");
            return;
        }

        if (expectedSha256 != null && expectedSha256.startsWith("sha256:")) {
            expectedSha256 = expectedSha256.substring("sha256:".length());
        }
        if (expectedSha256 == null || !expectedSha256.matches("(?i)[a-f0-9]{64}")) {
            call.reject("Release SHA-256 bilgisi geçersiz; güvenlik nedeniyle kurulum durduruldu.");
            return;
        }

        try {
            Uri apkUri = downloadManager().getUriForDownloadedFile(idValue);
            if (apkUri == null) {
                call.reject("APK indirmesi henüz tamamlanmadı.");
                return;
            }

            String actualSha256 = sha256(apkUri);
            if (!expectedSha256.equalsIgnoreCase(actualSha256)) {
                call.reject("İndirilen APK'nın SHA-256 özeti eşleşmiyor. Kurulum engellendi.");
                return;
            }

            // Verify the actual package on-device, not only the GitHub asset hash.
            // This blocks a wrong package, downgrade, or signer change before
            // Android's installer is opened.
            verifyDownloadedUpdate(apkUri);

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                && !getContext().getPackageManager().canRequestPackageInstalls()) {
                Intent settings = new Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + getContext().getPackageName())
                );
                settings.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(settings);

                JSObject result = new JSObject();
                result.put("requiresPermission", true);
                call.resolve(result);
                return;
            }

            Intent install = new Intent(Intent.ACTION_VIEW);
            install.setDataAndType(apkUri, "application/vnd.android.package-archive");
            install.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            install.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(install);

            JSObject result = new JSObject();
            result.put("requiresPermission", false);
            result.put("launched", true);
            result.put("sha256", actualSha256);
            call.resolve(result);
        } catch (Exception error) {
            call.reject("Güvenli güncelleme doğrulaması veya Android kurulum ekranı açılamadı: "
                + error.getMessage(), error);
        }
    }

    private void verifyDownloadedUpdate(Uri apkUri) throws Exception {
        File cachedApk = File.createTempFile(
            "zuno-update-verify-", ".apk", getContext().getCacheDir()
        );
        try {
            try (InputStream input = getContext().getContentResolver().openInputStream(apkUri);
                 FileOutputStream output = new FileOutputStream(cachedApk)) {
                if (input == null) {
                    throw new IllegalStateException("İndirilen APK dosyası okunamıyor.");
                }
                byte[] buffer = new byte[16 * 1024];
                int count;
                while ((count = input.read(buffer)) != -1) {
                    output.write(buffer, 0, count);
                }
                output.flush();
            }

            PackageManager packageManager = getContext().getPackageManager();
            int packageFlags = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                ? PackageManager.GET_SIGNING_CERTIFICATES
                : PackageManager.GET_SIGNATURES;

            PackageInfo candidate = packageManager.getPackageArchiveInfo(
                cachedApk.getAbsolutePath(), packageFlags
            );
            if (candidate == null) {
                throw new IllegalStateException("İndirilen dosya geçerli bir Android APK değil.");
            }
            if (!getContext().getPackageName().equals(candidate.packageName)) {
                throw new IllegalStateException("APK paket kimliği mevcut ZUNO uygulamasıyla eşleşmiyor.");
            }

            PackageInfo installed = packageManager.getPackageInfo(
                getContext().getPackageName(), packageFlags
            );
            long candidateVersionCode = getVersionCode(candidate);
            long installedVersionCode = getVersionCode(installed);
            if (candidateVersionCode <= installedVersionCode) {
                throw new IllegalStateException(
                    "Güncelleme sürüm kodu mevcut sürümden yüksek değil ("
                        + candidateVersionCode + " <= " + installedVersionCode + ")."
                );
            }

            if (!signerFingerprints(candidate).equals(signerFingerprints(installed))) {
                throw new IllegalStateException(
                    "APK imza sertifikası kurulu ZUNO uygulamasından farklı. Güncelleme engellendi."
                );
            }
        } finally {
            if (cachedApk.exists()) {
                cachedApk.delete();
            }
        }
    }

    private long getVersionCode(PackageInfo info) {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
            ? info.getLongVersionCode()
            : (long) info.versionCode;
    }

    private Set<String> signerFingerprints(PackageInfo info) throws Exception {
        Signature[] signers;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            if (info.signingInfo == null) {
                throw new IllegalStateException("APK imza bilgisi okunamadı.");
            }
            signers = info.signingInfo.getApkContentsSigners();
        } else {
            signers = info.signatures;
        }

        if (signers == null || signers.length == 0) {
            throw new IllegalStateException("APK imza sertifikası bulunamadı.");
        }

        Set<String> fingerprints = new TreeSet<>();
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        for (Signature signer : signers) {
            if (signer == null) {
                throw new IllegalStateException("APK imza sertifikası geçersiz.");
            }
            fingerprints.add(toHex(digest.digest(signer.toByteArray())));
        }
        return fingerprints;
    }

    private String toHex(byte[] bytes) {
        StringBuilder output = new StringBuilder(bytes.length * 2);
        for (byte value : bytes) {
            output.append(String.format(Locale.ROOT, "%02x", value & 0xff));
        }
        return output.toString();
    }

    private String sha256(Uri uri) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (InputStream input = getContext().getContentResolver().openInputStream(uri)) {
            if (input == null) {
                throw new IllegalStateException("İndirilen APK dosyası okunamıyor.");
            }
            byte[] buffer = new byte[16 * 1024];
            int count;
            while ((count = input.read(buffer)) != -1) {
                digest.update(buffer, 0, count);
            }
        }

        return toHex(digest.digest());
    }
}
