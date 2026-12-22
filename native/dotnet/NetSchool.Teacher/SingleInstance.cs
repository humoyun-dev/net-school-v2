using System.IO;
using System.IO.Pipes;

namespace NetSchool.Teacher;

// Bitta nusxa: `Local\NetSchool.Teacher` mutexi. Ikkinchi ishga tushirish birinchi nusxaga quvur orqali «oldinga chiqar» deydi.
internal sealed class SingleInstance : IDisposable
{
    internal const string TeacherName = "Local\\NetSchool.Teacher";
    private readonly Mutex mutex;
    private readonly string name;

    private SingleInstance(Mutex mutex, string name, bool first)
    {
        this.mutex = mutex;
        this.name = name;
        IsFirst = first;
    }

    internal bool IsFirst { get; }

    internal static SingleInstance Acquire(string name)
    {
        // createdNew == true: mutexni shu nusxa yaratdi (jarayon tugasa yoki Dispose bo‘lsa, u yo‘qoladi).
        var mutex = new Mutex(true, name, out var first);
        return new(mutex, name, first);
    }

    // Quvur nomi foydalanuvchiga xos: boshqa foydalanuvchi sessiyasidagi nusxa bilan to‘qnashmaydi.
    private static string Pipe(string name) => $"{name.Replace('\\', '.')}.{Environment.UserName}";

    internal async Task ListenAsync(Action show, CancellationToken token)
    {
        while (!token.IsCancellationRequested)
        {
            await using var server = new NamedPipeServerStream(Pipe(name), PipeDirection.In, 1,
                PipeTransmissionMode.Byte, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
            await server.WaitForConnectionAsync(token);
            show();
        }
    }

    // Dispatcher oqimidan chaqiriladi. Naiv `.GetAwaiter().GetResult()` UI oqimini band qiladi va await davomi
    // shu oqimga qaytmoqchi bo‘lib qotadi, shuning uchun ish alohida oqimda bajariladi.
    internal static bool SignalFirst(string name, TimeSpan timeout) =>
        Task.Run(() => SignalFirstAsync(name, timeout)).GetAwaiter().GetResult();

    internal static async Task<bool> SignalFirstAsync(string name, TimeSpan timeout)
    {
        try
        {
            await using var client = new NamedPipeClientStream(".", Pipe(name), PipeDirection.Out, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
            await client.ConnectAsync((int)timeout.TotalMilliseconds).ConfigureAwait(false);
            return true;
        }
        catch (Exception ex) when (ex is TimeoutException or IOException or UnauthorizedAccessException) { return false; }
    }

    public void Dispose() => mutex.Dispose();
}
