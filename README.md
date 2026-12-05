# ZUNO APK

Telefon odaklı Android proje çalışma alanı. GitHub Pages arayüzü projeleri tarayıcıda düzenler; Android APK üretimi GitHub Actions üzerinden yapılır.

## GitHub Pages
Repository → Settings → Pages → Deploy from a branch → `main` / `/(root)`.

## Özellikler
- Mobil uyumlu proje oluşturma ve yönetme
- Dosya editörü, HTML/CSS/JS canlı önizleme
- Dosya/ZIP içe aktarma ve proje ZIP dışa aktarma
- JSON proje yedeği / geri yükleme
- Taslakların cihaz tarayıcısında saklanması
- PWA kabuğu ve temel çevrimdışı önbellek

**Önemli:** GitHub Pages tarayıcı arayüzü Android SDK/Gradle çalıştırmaz. ZUNO'nun kendi APK'sı da kullanıcı projelerinin APK'ları da GitHub Actions üzerinde derlenir. Özel APK Builder akışında Cloudflare Worker yalnızca güvenli dosya aktarımı, yetkilendirme ve iş başlatma görevini üstlenir; Android SDK/Gradle GitHub'ın geçici runner'ında çalışır. Küçük bir Cloudflare Worker istekleri doğrular, yüklenen proje dosyalarını özel Workers KV alanında tutar ve yalnızca yetkili derleme workflow'unu başlatır. Android SDK / Gradle derlemesi GitHub'ın geçici runner'ında yapılır; Render sunucusu kullanılmaz.

## Gerçek, imzalı Android Release APK
Workflow: [ZUNO Android Release APK](.github/workflows/build-android.yml)

Workflow desteklenen kaynak değişikliklerinde otomatik çalışır; ayrıca Actions sayfasından manuel başlatılabilir. Başarılı derlemede:
1. Capacitor Android kabuğu oluşturulur ve web dosyaları senkronize edilir.
2. GitHub Actions secrets ile **Release** imzası uygulanır.
3. APK, `ZUNO-APK-release` artifact olarak yüklenir.
4. Aynı APK GitHub Release'e eklenir; sürüm etiketi `zuno-apk-0.2.<run_number>` biçimindedir.

Uygulamanın kendi GitHub Actions Release APK'sı mevcut ZUNO release keystore secret'larıyla imzalanır. Builder API ise kullanıcı uygulamalarına ayrı, otomatik oluşturulmuş imza anahtarları verir; iki imza sistemi birbirinden bağımsızdır. Anahtarların kalıcı saklanması için Builder API'de persistent disk gerekir.

## Güncelleme kontrolü

Android paketindeki sürüm meta verisi workflow tarafından `0.2.<run_number>` olarak damgalanır; Android versionCode da her workflow çalışmasında artar. Uygulamanın güncelleme ekranı GitHub Releases API'deki son yayını kontrol eder ve Release içindeki APK varlığını arar.

Android APK'da güncelleme düğmesi yerel `ZunoUpdater` Capacitor eklentisini kullanır. APK Android DownloadManager ile uygulama klasörüne indirilir; indirme durumu ve ilerlemesi ekranda gösterilir. Kurulumdan önce indirilen dosyanın SHA-256 özeti GitHub Release asset metadata'sıyla karşılaştırılır. Özet uyuşmazsa kurulum engellenir. Doğrulama geçerse Android paket yükleyicisi açılır. Android 8 ve üzeri sürümlerde ilk kullanımda ZUNO için “Bu kaynaktan uygulama yüklemeye izin ver” izni gerekebilir; kullanıcı bu izni verip güncelleme düğmesine yeniden basar. Kurulum onayını her zaman Android gösterir; sessiz kurulum yapılmaz. Web/PWA sürümünde normal GitHub APK indirme bağlantısı kullanılır.

APK'nın mevcut kurulumun üzerine yüklenebilmesi için aynı package ID (`com.mm2ultimatehub.zunoapk`) ve **aynı release imza sertifikası** gerekir. Workflow yeni imzayı hem yapılandırılmış keystore hem de son yayınlanmış APK ile karşılaştırarak kontrol eder.

## Kullanıcı projelerini gerçek APK'ya dönüştürme

Build ekranı bir sihirbaz olarak çalışır:
1. Çalışma alanındaki projeyi seç veya hazır web çıktısı ZIP'ini yükle.
2. Uygulama adını ve isteğe bağlı PNG/JPG simgesini belirle.
3. Android izinlerini seç.
4. Açılış deneyimini belirle: marka animasyonu, kendi görselin/video dosyan, YouTube, Vimeo veya doğrudan açılış.
5. İmzalı Release APK oluştur.

Derleme akışı:
- Tarayıcı, proje ZIP'ini ve isteğe bağlı görsel/video/simge dosyalarını Cloudflare Worker'a ayrı ayrı yükler.
- Worker dosyaları herkese açık olmayan Workers KV namespace'ında saklar ve GitHub Actions `workflow_dispatch` olayını tetikler.
- GitHub Actions runner'ı ZIP'i güvenli şekilde açar, Capacitor Android kabuğunu üretir ve Release APK'yı derler.
- Her Android paket kimliği için ayrı imza anahtarı bir kez oluşturulur. Keystore ve parolası özel Workers KV alanında tutulur; sonraki güncellemelerde aynı anahtar kullanılır.
- APK imzası, paket kimliği, versionName/versionCode ve SHA-256 doğrulanır. APK özel Workers KV alanına aktarılır; yalnızca yetkili kullanıcı kendi build indirmesini alabilir.

**Altyapı dosyaları**
- [GitHub Actions build workflow](.github/workflows/build-user-app.yml)
- [Actions build script](scripts/build-user-app.mjs)
- [Cloudflare Worker gateway](cloudflare/builder-worker.js)
- [Builder yapılandırma ve testleri](builder-api/)

**Bir defalık yönetici kurulumu:** Cloudflare'da oluşturulmuş `ZUNO APK Builder` KV namespace'i Worker'a `BUILDS` adıyla bağlandı. Kalan tek seferlik kurulum: Worker secrets bölümüne `GITHUB_TOKEN` ve `BUILDER_ACCESS_KEY` eklemek. GitHub token yalnızca bu repoda Actions: read/write yetkisine sahip olmalı. Token tarayıcıya veya kaynak koda konmaz. Worker kurulumu yapılmadan build ekranı APK üretmez.

Kaynak ZIP'inde `index.html` bulunmalı; React/Vite projelerinde production `dist/` klasörünü ZIP'le. Bu sürüm ham React/Vite kaynak kodunu npm script'leri çalıştırarak derlemez. İzinleri manifest'e eklemek tek başına kamera/mikrofon/konum özelliği oluşturmaz; proje kodu da bu özellikleri uygulamalı ve gerektiğinde Android çalışma zamanı izni istemelidir. YouTube/Vimeo gömme izinleri ve medya kullanım hakları kullanıcıya aittir.

## Güvenlik
GitHub fine-grained token, Builder erişim anahtarı ve her uygulamanın keystore parolası yalnızca Cloudflare Worker secrets / özel Workers KV alanında saklanır. Bunları HTML/JavaScript içine veya Git commit'lerine eklemeyin.
