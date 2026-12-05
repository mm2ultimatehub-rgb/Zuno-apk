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

**Önemli:** GitHub Pages tarayıcı arayüzü Android SDK/Gradle çalıştırmaz. Bu nedenle ZUNO uygulamasının kendi APK'sı GitHub Actions ile; kullanıcının seçtiği çalışma projesinin APK'sı ise ayrı `builder-api` servisiyle derlenir. Builder API'nin kaynak kodu ve Docker imajı repodadır; gerçek kullanım için Render gibi Android SDK çalıştırabilecek, yeterli belleğe ve kalıcı diske sahip bir sunucuya dağıtılması gerekir.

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

Build ekranı artık sihirbaz olarak çalışır:
1. Çalışma alanındaki projeyi seç veya hazır web çıktısı ZIP'ini yükle.
2. Uygulama adını belirle; paket kimliği otomatik hazırlanır.
3. İhtiyaç duyulan Android izinlerini seç.
4. Açılış deneyimini seç: animasyonlu marka ekranı, kendi görselin, kendi videon, YouTube, Vimeo veya doğrudan açılış.
5. İsteğe bağlı özel uygulama simgesi ekle ve imzalı APK oluştur.

Version name ve version code her uygulama için otomatik artırılır. Build servisi her paket kimliği için ayrı bir Release imza anahtarı oluşturur ve sonraki güncellemelerde aynı anahtarı kullanır. Anahtarlar `BUILD_DATA_DIR/signing-keys/` altında tutulduğu için Render'da kalıcı disk zorunludur. Bu diskin kaybolması uygulama güncellemelerini bozabilir; yedeklenmelidir.

- Backend kaynakları: [builder-api](builder-api/)
- Container: [builder-api/Dockerfile](builder-api/Dockerfile)
- Kurulum ve API yapılandırması: [builder-api/README.md](builder-api/README.md)
- Arayüzde backend URL ve API anahtarı yalnızca gelişmiş yönetici ayarlarında bulunur.
- Kaynak ZIP'inde `index.html` olmalı. React/Vite projelerinde production `dist/` klasörünü ZIP'le; bu sürüm ham React/Vite kaynak kodunu derlemez.
- İzinleri manifest'e eklemek tek başına kamera/mikrofon/konum özelliği oluşturmaz. Proje kodu özelliği uygulamalı ve Android çalışma zamanı iznini istemelidir.
- YouTube/Vimeo açılış videoları internete ve video sahibinin gömme iznine bağlıdır. Yüklenen/harici medya için gerekli kullanım hakları kullanıcıya aittir.

**Dağıtım durumu:** Builder API kaynak kodu ve Docker doğrulamaları repoda. Gerçek APK build ekranının çalışması için Render web servisi, kalıcı disk, `BUILD_API_KEY` ve CORS origin listesi yönetici tarafından bir kez yapılandırılmalıdır. Bu dağıtım henüz yapılmadı.
 
## Güvenlik
API anahtarlarını veya imza parolalarını HTML/JavaScript içine ya da commit'e eklemeyin. Resmî ZUNO APK imza anahtarı GitHub Actions secrets içinde; kullanıcı uygulamalarının ayrı anahtarları Builder API kalıcı diskinde saklanır.
