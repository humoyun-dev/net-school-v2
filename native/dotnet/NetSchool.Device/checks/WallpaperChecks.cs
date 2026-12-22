using System.Security.Cryptography;
using System.Text;
using NetSchool.Device;
using NetSchool.Device.Helper;

// Companion `wallpaper-guard.test.ts` va `wallpaper-image.test.ts` dan ko'chirilgan.
internal static partial class OsChecks
{
    private sealed class WallWorld(string initial, Func<string, string>? normalize = null) : IWallpaperPort, IWallpaperStore
    {
        public readonly List<string> Calls = [], Errors = [];
        public string Current = initial;
        public string? Saved, Applied;
        public bool FailSet, FailKeep;
        public string Get() => Current;
        public void Set(string path)
        {
            Calls.Add("set " + path);
            if (!FailSet) Current = normalize?.Invoke(path) ?? path;
        }
        public string Keep(string path) => FailKeep ? throw new UnauthorizedAccessException("nusxa") : @"C:\copy\" + path.Split('\\')[^1];
        public void RefreshPolicy() => Calls.Add("refresh");
        public string? Load() => Saved;
        public void Save(string? path) => Saved = path;
        public string? LoadApplied() => Applied;
        public void SaveApplied(string sha256) => Applied = sha256;
        public WallpaperGuard Guard() => new(this, this, Errors.Add);
        public string Log => string.Join(" | ", Calls);
    }

    private static WallpaperTarget Img(char n) => new(new string(n, 64), $@"C:\img\{new string(n, 64)}.jpg");

    private static void Guard()
    {
        var w = new WallWorld(@"C:\Users\s\cat.jpg");
        var g = w.Guard();
        g.Tick(true);
        g.Tick(true);
        Check.True(w.Saved == @"C:\copy\cat.jpg" && w.Log == "refresh", "qulflash joriy oboi nusxasini saqlaydi va siyosatni bir marta yangilaydi");

        w.Current = @"C:\Users\s\Downloads\dog.png";
        g.Tick(true);
        Check.True(w.Current == @"C:\copy\cat.jpg" && w.Log == @"refresh | set C:\copy\cat.jpg", "o'zgargan oboi qulflangan nusxaga qaytadi");

        w = new WallWorld(@"C:\Users\s\cat.jpg", _ => @"C:\Users\s\AppData\Roaming\Microsoft\Windows\Themes\TranscodedWallpaper");
        g = w.Guard();
        g.Tick(true);
        w.Current = @"C:\dog.png";
        g.Tick(true);
        g.Tick(true);
        g.Tick(true);
        Check.Eq(w.Calls.Count(c => c.StartsWith("set")), 1, "Windows boshqa yo'l qaytarsa tiklash tsikli bo'lmaydi");

        w = new WallWorld(@"C:\Users\s\cat.jpg");
        g = w.Guard();
        g.Tick(true);
        w.Current = @"c:\COPY\CAT.JPG";
        g.Tick(true);
        Check.Eq(w.Log, "refresh", "harf registri farqi o'zgarish emas");

        w = new WallWorld(@"C:\cat.jpg");
        g = w.Guard();
        g.Tick(true);
        w.FailSet = true;
        w.Current = @"C:\dog.png";
        g.Tick(true);
        g.Tick(true);
        Check.True(w.Calls.Count(c => c.StartsWith("set")) == 2 && w.Errors.Count == 2, "qaytmagan oboi qayta uriniladi va hech qachon 'bizniki' bo'lmaydi");

        w = new WallWorld(@"C:\cat.jpg");
        g = w.Guard();
        g.Tick(true);
        g.Tick(false);
        Check.True(w.Saved == null, "qoida o'chsa qulf unutiladi");
        w.Current = @"C:\dog.png";
        g.Tick(false);
        Check.Eq(w.Current, @"C:\dog.png", "o'chiq qoida oboiga tegmaydi");
        g.Tick(true);
        Check.True(w.Saved == @"C:\copy\dog.png" && w.Log == "refresh | refresh", "qayta yoqilganda o'sha paytdagi oboi qulflanadi");

        w = new WallWorld(@"C:\cat.jpg");
        w.Guard().Tick(true);
        w.Current = @"C:\dog.png";
        w.Guard().Tick(true);
        Check.Eq(w.Current, @"C:\copy\cat.jpg", "qayta ishga tushgan jarayon saqlangan qulfni ushlaydi");

        w = new WallWorld("");
        g = w.Guard();
        g.Tick(true);
        w.Current = @"C:\dog.png";
        g.Tick(true);
        Check.True(w.Log == "refresh | set " && w.Current == "", "bir rangli fon rasmsiz holat sifatida qulflanadi");

        w = new WallWorld(@"C:\cat.jpg");
        g = w.Guard();
        g.Tick(true, Img('a'));
        Check.Eq(w.Current, Img('a').Path, "qulf yoqiq: maktab rasmi qo'yiladi");
        w.Current = @"C:\dog.png";
        g.Tick(true, Img('a'));
        Check.True(w.Current == Img('a').Path && w.Saved == Img('a').Path, "maktab rasmi qaytariladi");

        w = new WallWorld(@"C:\cat.jpg");
        g = w.Guard();
        g.Tick(true, new WallpaperTarget(new string('a', 64), null));
        Check.True(w.Saved == null, "yuklanmagan rasm paytida eski oboi qulflanmaydi");
        g.Tick(true, Img('a'));
        Check.Eq(w.Current, Img('a').Path, "tayyor bo'lgach rasm qulflanadi");

        w = new WallWorld(@"C:\cat.jpg");
        g = w.Guard();
        g.Tick(false, Img('a'));
        Check.Eq(w.Current, Img('a').Path, "qulf o'chiq: rasm qo'yiladi");
        w.Current = @"C:\dog.png";
        g.Tick(false, Img('a'));
        Check.Eq(w.Current, @"C:\dog.png", "har sha256 bir marta");
        g.Tick(false, Img('b'));
        Check.Eq(w.Current, Img('b').Path, "yangi rasm");
        w.Current = @"C:\dog.png";
        w.Guard().Tick(false, Img('b'));
        Check.Eq(w.Current, @"C:\dog.png", "qayta ishga tushganda ham eslab qolinadi");

        w = new WallWorld(@"C:\cat.jpg");
        g = w.Guard();
        g.Tick(true, Img('a'));
        g.Tick(true);
        Check.Eq(w.Current, Img('a').Path, "rasm olib tashlansa joriy oboi qoladi (qulf yoqiq)");
        g.Tick(false);
        Check.Eq(w.Current, Img('a').Path, "rasm olib tashlansa joriy oboi qoladi (qulf o'chiq)");

        var dir = Directory.CreateTempSubdirectory("netschool-guard-").FullName;
        try
        {
            var store = new FileWallpaperStore(Path.Combine(dir, "wallpaper"));
            Check.True(store.Load() == null && store.LoadApplied() == null, "holat fayli yo'q");
            store.Save(@"C:\copy\cat.jpg");
            store.SaveApplied("abc");
            var again = new FileWallpaperStore(Path.Combine(dir, "wallpaper"));
            Check.True(again.Load() == @"C:\copy\cat.jpg" && again.LoadApplied() == "abc", "holat diskdan tiklanadi");
            again.Save(null);
            Check.True(again.Load() == null, "qulf unutiladi");

            var images = Path.Combine(dir, "images");
            Directory.CreateDirectory(images);
            var bytes = "rasm"u8.ToArray();
            var image = new WallpaperImage(Convert.ToHexStringLower(SHA256.HashData(bytes)), "image/jpeg", bytes.Length);
            var world = new WallWorld(@"C:\cat.jpg");
            var watch = new WallpaperWatch(world.Guard(), images);
            watch.Tick();
            Check.Eq(world.Log, "", "xizmatdan holat kelmaguncha hech narsa qilinmaydi");
            watch.Update(new WallpaperState(true, image));
            File.WriteAllText(Path.Combine(images, image.FileName), "buzilgan");
            watch.Tick();
            Check.True(world.Saved == null && world.Current == @"C:\cat.jpg", "SHA-256 mos kelmagan fayl qo'yilmaydi");
            File.WriteAllBytes(Path.Combine(images, image.FileName), bytes);
            watch.Tick();
            Check.Eq(world.Current, Path.Combine(images, image.FileName), "tekshirilgan rasm qo'yiladi");
        }
        finally { Directory.Delete(dir, true); }
    }

    // O'quvchi o'z katalogidagi holat fayllarini o'qib yoki yozib bo'lmaydigan qila oladi (masalan, fayl o'rniga katalog):
    // qo'riqchi yiqilmaydi (u UI jarayonida yasaladi) va qulf xotiradagi holat bilan ishlayveradi.
    private static void Unreadable()
    {
        var dir = Directory.CreateTempSubdirectory("netschool-state-").FullName;
        try
        {
            Directory.CreateDirectory(Path.Combine(dir, "wallpaper-lock.json"));
            Directory.CreateDirectory(Path.Combine(dir, "wallpaper-image.json"));
            var w = new WallWorld(@"C:\cat.jpg");
            var g = new WallpaperGuard(w, new FileWallpaperStore(dir), w.Errors.Add);
            g.Tick(true);
            w.Current = @"C:\dog.png";
            g.Tick(true);
            Check.Eq(w.Current, @"C:\copy\cat.jpg", "holat fayllari o'rnida katalog: qulf baribir ishlaydi");
            g.Tick(false);
            w.Current = @"C:\fox.png";
            g.Tick(true);
            w.Current = @"C:\dog.png";
            g.Tick(true);
            Check.Eq(w.Current, @"C:\copy\fox.png", "yozib bo'lmasa ham o'chgan qulf unutiladi");
            g.Tick(false, Img('a'));
            w.Current = @"C:\dog.png";
            g.Tick(false, Img('a'));
            Check.Eq(w.Current, @"C:\dog.png", "yozib bo'lmasa ham maktab rasmi bir marta qo'yiladi");
        }
        finally { Directory.Delete(dir, true); }

        // `wallpaper` katalogining o'rnida fayl: hech narsa yozilmaydi, nusxa ham olinmaydi.
        var file = Path.GetTempFileName();
        try
        {
            var w = new WallWorld(@"C:\cat.jpg") { FailKeep = true };
            var g = new WallpaperGuard(w, new FileWallpaperStore(file), w.Errors.Add);
            g.Tick(true);
            w.Current = @"C:\dog.png";
            g.Tick(true);
            Check.Eq(w.Current, @"C:\cat.jpg", "nusxa olib bo'lmasa asl yo'l qulflanadi");
        }
        finally { File.Delete(file); }
    }

    private static async Task Images()
    {
        var dir = Directory.CreateTempSubdirectory("netschool-images-").FullName;
        try
        {
            var bytes = "not really a jpeg"u8.ToArray();
            var sha = Convert.ToHexStringLower(SHA256.HashData(bytes));
            var image = new WallpaperImage(sha, "image/jpeg", bytes.Length);
            var clock = new FakeClock();
            var paths = new List<string>();
            var errors = new List<string>();
            var content = bytes;
            var images = new WallpaperImages(async (url, to, size, _) =>
            {
                paths.Add(url);
                await using var file = new FileStream(to, FileMode.CreateNew);
                await file.WriteAsync(content);
            }, dir, clock, errors.Add);
            async Task Ensure(WallpaperImages target, WallpaperImage? value)
            {
                target.Ensure(value);
                await target.Completion;
            }
            string Names() => string.Join(',', Directory.GetFiles(dir).Select(Path.GetFileName).Order(StringComparer.Ordinal));
            var final = Path.Combine(dir, sha + ".jpg");

            await Ensure(images, null);
            Check.Eq(paths.Count, 0, "rasm yo'q: yuklanmaydi");
            content = "tampered"u8.ToArray();
            await Ensure(images, image);
            Check.True(errors.Count == 1 && Names() == "", "SHA-256 mos kelmasa fayl qolmaydi");
            await Ensure(images, image);
            Check.Eq(paths.Count, 1, "backoff tugamaguncha qayta yuklanmaydi");
            clock.Advance(61_000);
            content = bytes;
            File.WriteAllText(Path.Combine(dir, new string('b', 64) + ".png"), "old");
            File.WriteAllText(Path.Combine(dir, "qoldiq.part"), "half");
            File.WriteAllText(Path.Combine(dir, "wallpaper-lock.json"), "{}");
            await Ensure(images, image);
            Check.True(File.ReadAllBytes(final).SequenceEqual(bytes) && paths[^1] == "/api/v1/device/wallpaper/" + sha, "tekshirilgan rasm saqlanadi");
            Check.Eq(Names(), sha + ".jpg,wallpaper-lock.json", "faqat joriy rasm qoladi");

            var fresh = new WallpaperImages((_, _, _, _) => throw new InvalidOperationException("yuklanmasligi kerak"), dir, clock, errors.Add);
            errors.Clear();
            await Ensure(fresh, image);
            Check.Eq(errors.Count, 0, "oldingi ishga tushishdagi tekshirilgan fayl qayta yuklanmaydi");
            File.WriteAllText(final, "tampered");
            var calls = paths.Count;
            await Ensure(new WallpaperImages(async (url, to, _, _) =>
            {
                paths.Add(url);
                await File.WriteAllBytesAsync(to, bytes);
            }, dir, clock), image);
            Check.True(paths.Count == calls + 1 && File.ReadAllBytes(final).SequenceEqual(bytes), "diskda buzilgan fayl almashtiriladi");
        }
        finally { Directory.Delete(dir, true); }
    }
}
