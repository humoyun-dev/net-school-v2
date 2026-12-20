# B02 · Windows talaba ko‘ruvchisi

Talaba **O‘qituvchi namoyishini ochish** tugmasini bosganda alohida WinForms oynasi joriy namoyishga ulanadi. Oyna odatiy foydalanuvchi huquqlarida ishlaydi. **Namoyishni yopish**, Esc va oynaning × tugmasi sessiyani tugatadi. Qulf, foydalanuvchi almashishidagi konsol uzilishi, RDP uzilishi yoki logoff haqida Win32 xabari kelganda oyna yopiladi. Bildirishnomaga obuna bo‘lish ishlamasa, tomosha boshlanmaydi. Qayta ochish uchun talabaning yangi tanlovi kerak.

`StudentWatchSession.RunAsync` fonga beriladi. Uning tugashi yoki xatosi ko‘ruvchini yopadi. Dekoder yuqoridan pastga zich joylangan BGRA massivini topshiradi. Har sessiya faqat oxirgi yaroqli kadrga havolani saqlaydi. UI taymeri o‘zgargan tasvir uchun 33 ms oraliqda qayta chizishni so‘raydi. Chizish vaqtida massiv xotirada mahkamlanadi va asl nisbatida joylanadi. Kadrlar uchun disk yoki UI xabarlari navbati ishlatilmaydi.

20 soniya birinchi kadrgacha ham, ketma-ket kadrlar orasida ham amal qiladi. Monoton taymer UI oqimidan mustaqil. To‘xtashda oxirgi kadr tashlanadi va sessiya tokeni bekor qilinadi. Oldingi chaqiruv tugaguncha ochish tugmasi faol bo‘lmaydi. Kech kelgan callback avvalgi sessiya holatiga murojaat qiladi. [Namoyish qarori](../../../docs/adr/0020-teacher-screen-share.md)

## Windows x64 paketini yig‘ish

Media yoqilgan hubda `2bdce73` dagi qurilma tomosha marshrutlari yoki mos yangiroq talqin kerak. Kompyuter Companion profilida avval ro‘yxatdan o‘tgan va hub CA sertifikati Windows’da ishonchli bo‘lishi kerak. [Go brokeri](../../helper/cmd/netschool-watch) profilga odatiy foydalanuvchi huquqi bilan murojaat qiladi. U faol dars va namoyish ID sini tekshiradi, faqat shu namoyishni ko‘rish ruxsatini oladi va holatni har 5 soniyada qayta so‘raydi. Tasdiq 12 soniya kelmasa, oyna ikkala Go jarayonini ham yopadi.

Repo ildizida .NET 10 SDK va Go 1.26.12 bilan bajaring.

```sh
dotnet publish native/dotnet/NetSchool.Student.Windows/NetSchool.Student.Windows.csproj -c Release -r win-x64 --self-contained true
```

`bin/Release/net10.0-windows10.0.19041.0/win-x64/publish/` katalogini butunligicha saqlang. Kirish nuqtasi — `NetSchool.Student.exe`. Publish vaqtida `native/helper/cmd/netschool-watch` manbasidan `NetSchool.Watch.exe`, `native/media` manbasidan `NetSchool.Media.exe` yig‘ilib, yig‘ma yoniga yoziladi. `NetSchool.Media.Windows.dll` Windows dekoderini beradi.

## Sinov

Repo ildizidan birinchi buyruqni .NET 10 muhitida bajaring. Keyingi ikkitasining to‘liq sinovi interaktiv Windows x64 sessiyasini talab qiladi.

```sh
dotnet run -c Release --project native/dotnet/NetSchool.Student.Windows/checks/FrameCheck.csproj
dotnet run -c Release --project native/dotnet/NetSchool.Student.Windows/checks/windows/WindowCheck.csproj
dotnet run -c Release --project tests/migration/WatchPipeCheck/WatchPipeCheck.csproj
```

- **Bajarildi.** Portativ sinov mingta kadr ortidan faqat eng so‘nggisi qolishini, qayta chizish so‘rovlarining birlashishini, BGRA uzunligi va o‘lchamlarini, birinchi va keyingi kadr muddatlarini, to‘xtashdan keyingi callback’larni tekshirdi. Windows x64 paketi haqiqiy sessiya, dekoder va Go manbalari bilan kross-yig‘ildi. Uchta bajariladigan faylning PE x64 sarlavhasi va ikkala Go dasturining modul yo‘li tekshirildi.
- **Windows’da bajarilishi qolgan.** `WindowCheck` yig‘ildi. U sintetik kadrning rangi va nisbatini xotirada tekshiradi. Yopish, Esc, shu sinov oynasiga yuborilgan WTS xabarlari, sessiya xatosi va 20 soniyalik jimlikdan so‘ng bekor qilishni kuzatadi. Haqiqiy Windows’da qulf, RDP uzilishi, Media Foundation orqali dekodlash va bir dars namoyishini oxirigacha ko‘rish alohida qabul dalilini talab qiladi.

Windows x64 o‘rnatish sinovida talaba oynasi, Watch, Media va alohida LocalService uchun bitta MSI yig‘iladi. [B04 talaba paketi](../../../packaging/windows/student/README.md)
