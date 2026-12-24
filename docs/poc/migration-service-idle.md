# B03 · Windows fon xizmatining CPU va xotira sarfi

Bir xil Windows x64 sinov mashinasida `NetSchool.Service` ning self-contained va Native AOT yig‘ilmalarini navbat bilan o‘lchang. Har bir yig‘ilma SCM orqali `LocalService` hisobida 15 daqiqa ishlaydi. Bu sinov mahalliy holatni yangilab turadigan hozirgi fon xizmatiga tegishli. Haqiqiy boshqaruv ulanishi qo‘shilgach o‘lchovni takrorlang.

## Ishga tushirish

Bir martalik Windows x64 muhitida .NET 10 SDK, Visual Studio C++ x64 yig‘ish vositalari va PowerShell 7.2+ kerak. SCM sinov xizmatini yaratish uchun PowerShell’ni mahalliy administrator sifatida oching. Repo ildizidan har safar yangi natija katalogini bering.

```powershell
pwsh -ExecutionPolicy Bypass -File ./scripts/migration/measure-service.ps1 -OutputDirectory ./b03-run-01
```

Skript ikkita Release yig‘ilmasida mahalliy tekshiruvni bajaradi, har birini qo‘lda ishga tushiriladigan `NetSchoolB03Idle` xizmati sifatida o‘lchaydi va olib tashlaydi. Oldindan shu nomdagi xizmat mavjud bo‘lsa ish boshlanmaydi. Natijalar `self-contained.json` va `native-aot.json` fayllariga yoziladi.

GitHub Actions’dagi **B03 Windows service** ishini qo‘lda ishga tushirish to‘liq o‘lchovni bajaradi. Tegishli fayllar o‘zgargan pull request uchun har bir yig‘ilmada besh intervalli qisqa sinov bajariladi. Qisqa sinov hisobotida `smoke: true` va `withinLimits: null` bo‘ladi. [Workflow](../../.github/workflows/service-idle.yml)

## Natijani o‘qish

- **CPU.** Har bir intervaldagi jarayon CPU vaqti ortishi o‘tgan haqiqiy vaqtga va Windows’dagi barcha protsessor guruhlarining jami faol mantiqiy protsessorlari soniga bo‘linadi. Qisqa sinov o‘lchagich uchun `DOTNET_PROCESSOR_COUNT` qiymatini o‘zgartiradi va JSON’dagi `logicalProcessors` ni Windows inventari bilan solishtiradi. 900 qiymat o‘sish tartibida saralanadi. 855-o‘rindagi qiymat (p95) mashina quvvatining 1% idan oshmasligi kerak. Hisobotda bitta yadroga nisbatan foiz ham bor. [GetActiveProcessorCount](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-getactiveprocessorcount) · [Process.TotalProcessorTime](https://learn.microsoft.com/en-us/dotnet/api/system.diagnostics.process.totalprocessortime?view=net-10.0)
- **RAM.** Xizmatning ishga tushganidan beri eng katta working set qiymati hamda namunalar ichidagi eng yuqori qiymat saqlanadi. Yuqori chegara 80 000 000 bayt. [Process.WorkingSet64](https://learn.microsoft.com/en-us/dotnet/api/system.diagnostics.process.workingset64?view=net-10.0)
- **Dalil.** JSON ichida commit, yig‘ilma turi, EXE xeshi, .NET SDK, OS, arxitektura, protsessor soni va barcha interval o‘lchovlari bor. Jarayon o‘lchov vaqtida yopilsa hisobot qabul qilinmaydi. To‘liq o‘lchov limitdan oshsa, skript natijani saqlaydi va xato kodi bilan tugaydi.

Kampus qabuli uchun ayni relizni 2 yadro / 4 GB va 4 yadro / 8 GB guruhlarida ham sinang. Ochiq talaba oynasi, xabarlar, yordam va videoning umumiy sarfi alohida dars profilida o‘lchanadi.
