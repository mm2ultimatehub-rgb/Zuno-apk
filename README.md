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

### İlk imza kurulumu
Repository → Settings → Secrets and variables → Actions içinde şu secrets bulunmalı:
- `ZUNO_KEYSTORE_BASE64` — release keystore dosyasının Base64 içeriği
- `ZUNO_KEYSTORE_PASSWORD`
- `ZUNO_KEY_ALIAS`
- `ZUNO_KEY_PASSWORD`

Keystore ve parolaları kaynak koda koymayın. Bu keystore kaybolursa veya değiştirilirse mevcut uygulamanın üzerine güncelleme imzalanamaz; anahtarı güvenli yedekleyin.

## Güncelleme kontrolü

Android paketindeki sürüm meta verisi workflow tarafından `0.2.<run_number>` olarak damgalanır; Android versionCode da her workflow çalışmasında artar. Uygulamanın güncelleme ekranı GitHub Releases API'deki son yayını kontrol eder ve Release içindeki APK varlığını arar.

Android APK'da güncelleme düğmesi yerel `ZunoUpdater` Capacitor eklentisini kullanır. APK Android DownloadManager ile uygulama klasörüne indirilir; indirme durumu ve ilerlemesi ekranda gösterilir. Kurulumdan önce indirilen dosyanın SHA-256 özeti GitHub Release asset metadata'sıyla karşılaştırılır. Özet uyuşmazsa kurulum engellenir. Doğrulama geçerse Android paket yükleyicisi açılır. Android 8 ve üzeri sürümlerde ilk kullanımda ZUNO için “Bu kaynaktan uygulama yüklemeye izin ver” izni gerekebilir; kullanıcı bu izni verip güncelleme düğmesine yeniden basar. Kurulum onayını her zaman Android gösterir; sessiz kurulum yapılmaz. Web/PWA sürümünde normal GitHub APK indirme bağlantısı kullanılır.

APK'nın mevcut kurulumun üzerine yüklenebilmesi için aynı package ID (`com.mm2ultimatehub.zunoapk`) ve **aynı release imza sertifikası** gerekir. Workflow yeni imzayı hem yapılandırılmış keystore hem de son yayınlanmış APK ile karşılaştırarak kontrol eder.

## Kullanıcı projelerini gerçek APK'ya dönüştürme

Build ekranı artık proje dosyalarını ZIP olarak `builder-api` servisine gönderir. Servis ZIP yollarını / symlink'leri / boyut limitlerini doğrular, statik HTML/CSS/JS dosyalarını Capacitor Android projesine aktarır ve Debug ya da Release APK derler. İş durumu sorgulanabilir; başarılı derleme APK indirme adresi ve SHA-256 özeti döndürür.

- Backend kaynakları: [builder-api](builder-api/)
- Container: [builder-api/Dockerfile](builder-api/Dockerfile)
- Kurulum, API endpoint'leri ve imzalama: [builder-api/README.md](builder-api/README.md)
- API anahtarı arayüzde yalnızca sekme oturumu boyunca saklanır.
- Release için mevcut ZUNO release keystore'unun aynı dört secret değeri backend ortamına güvenli şekilde eklenmelidir. Debug imzası, Release imzalı uygulamanın üzerine güncelleme kuramaz.
- İlk sürüm statik web projelerini destekler; React/Vite gibi kaynakları derlemek için ayrıca frontend build aşaması gerekir.

**Dağıtım durumu:** Builder API kaynak kodu eklendi ancak henüz Render servisi oluşturulmadı. Ücretsiz servis Android Gradle derlemesi için yeterli bellek/kalıcı disk garantisi vermediğinden ücretli altyapı kullanıcı onayı olmadan açılmaz. API çalışır hale gelmeden GitHub Pages build ekranı gerçek APK üretemez.

## Güvenlik
API anahtarlarını, keystore dosyasını veya parolalarını HTML/JavaScript içine ya da commit'e eklemeyin. Yalnızca GitHub Actions secrets kullanın.
