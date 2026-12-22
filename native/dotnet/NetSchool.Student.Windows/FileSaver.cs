using NetSchool.Device;
using NetSchool.Device.Ipc;

namespace NetSchool.Student.Windows;

// O'quvchi sessiyasidagi fayl ishlari, o'quvchi huquqi bilan: xizmat tekshirib bergan dars faylini saqlaydi va tanlangan topshiriqni
// o'qib xizmatga 1 MiB li bo'laklarda beradi (xizmat o'quvchi yo'llarini ochmaydi). WinForms'siz: `ServiceCheck` xizmat tomoni bilan
// birga sinaydi.
internal sealed class FileSaver(Func<string> folder, Func<PipeMessage, byte[]?, Task<bool>> send)
{
    private static readonly TimeSpan ReplyTimeout = TimeSpan.FromSeconds(30);

    private readonly Lock gate = new();
    private (long Id, FolderSave Save)? saving;
    private (long Id, TaskCompletionSource<bool> Reply)? waiting;
    private long transfer;

    // `Documents\NetSchool` (OneDrive/Folder Redirection bo'lsa Windows bergan joy). Bo'sh yo'l joriy katalogga yozishga aylanmasin.
    internal static string Documents()
    {
        var documents = Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments, Environment.SpecialFolderOption.Create);
        return documents.Length > 0 ? Path.Combine(documents, "NetSchool") : throw new DirectoryNotFoundException("Documents papkasi topilmadi");
    }

    // `saveFile`/`saveData` ni bajaradi va javobini qaytaradi. Disk ishi: UI oqimidan tashqarida chaqiriladi.
    internal SaveReplyMessage Save(PipeMessage message, byte[] bytes)
    {
        var id = message is SaveMessage offer ? offer.Id : ((SaveDataMessage)message).Id;
        SaveReplyMessage Reply(SaveState state, string? name = null) => new() { Id = id, State = state, Name = name };
        lock (gate)
        {
            try
            {
                if (message is SaveMessage file)
                {
                    Drop();
                    var opened = FolderSave.Open(folder(), file.Name, file.Size, file.Sha256);
                    if (opened.Existing is { } existing)
                    {
                        opened.Dispose();
                        return Reply(SaveState.Saved, existing);
                    }
                    saving = (id, opened);
                    return Reply(SaveState.Next);
                }
                if (saving is not { } current || current.Id != id) return Reply(SaveState.Failed);
                current.Save.Write(bytes);
                if (!current.Save.Complete) return Reply(SaveState.Next);
                var saved = current.Save.Commit();
                Drop();
                return Reply(SaveState.Saved, saved);
            }
            catch (Exception e)
            {
                Drop();
                return Reply(LessonFiles.IsDiskFull(e) ? SaveState.DiskFull : SaveState.Failed);
            }
        }
    }

    // false: faylni o'qib bo'lmadi, bo'sh, ulanish yo'q yoki xizmat qabul qilmadi.
    internal async Task<bool> SubmitAsync(string path, Guid lessonId)
    {
        try
        {
            await using var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 64 * 1024, useAsync: true);
            var size = file.Length;
            var written = File.GetLastWriteTimeUtc(file.SafeFileHandle);
            var id = Interlocked.Increment(ref transfer);
            var name = Path.GetFileName(path);
            for (long offset = 0; offset < size;)
            {
                var chunk = new byte[(int)Math.Min(SubmissionQueue.ChunkBytes, size - offset)];
                await file.ReadExactlyAsync(chunk);
                // Oxirgi bo'lakdan oldin (xizmat uni olishi bilan navbatga qo'yadi): nusxalanayotgan yoki saqlanayotgan fayl topshirilmaydi.
                // shortcut: hajm va yozilgan vaqt solishtiriladi; vaqtni kechiktiradigan yozuvchi bir xil hajmda sezilmaydi, kerak bo'lsa ikki marta o'qish.
                if (offset + chunk.Length == size && (file.Length != size || File.GetLastWriteTimeUtc(file.SafeFileHandle) != written)) return false;
                var reply = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
                lock (gate) waiting = (id, reply);
                var message = new SubmitMessage { Id = id, LessonId = lessonId, Name = name, Size = size, Offset = offset };
                if (!await send(message, chunk) || !await reply.Task.WaitAsync(ReplyTimeout)) return false;
                offset += chunk.Length;
            }
            return size > 0;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or TimeoutException or ArgumentException or NotSupportedException)
        {
            return false;
        }
    }

    internal void Replied(SubmitReplyMessage reply)
    {
        lock (gate) if (waiting is { } current && current.Id == reply.Id) current.Reply.TrySetResult(reply.Ok);
    }

    // Quvur uzildi: yarim saqlash o'chiriladi, kutilayotgan bo'lak rad etilgan hisoblanadi.
    internal void Reset()
    {
        lock (gate)
        {
            Drop();
            waiting?.Reply.TrySetResult(false);
        }
    }

    private void Drop()
    {
        saving?.Save.Dispose();
        saving = null;
    }
}
