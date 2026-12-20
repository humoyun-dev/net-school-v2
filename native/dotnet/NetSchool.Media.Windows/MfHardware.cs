using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using SharpGen.Runtime;
using Vortice.MediaFoundation;
using static Vortice.MediaFoundation.MediaFactory;

namespace NetSchool.Media.Windows;

[SupportedOSPlatform("windows")]
internal sealed class MfHardware : IDisposable
{
    private const int MaxCandidates = 8;
    private readonly int owner = Environment.CurrentManagedThreadId;
    private readonly IMFActivate activation;
    private bool ownsPlatform, disposed;

    internal IMFTransform Transform { get; private set; } = null!;
    internal IMFMediaEventGenerator Events { get; private set; } = null!;
    internal MfGpuInput? GpuInput { get; private set; }
    internal int NextIndex { get; }

    private MfHardware(IMFActivate activation, int nextIndex) =>
        (this.activation, NextIndex) = (activation, nextIndex);

    // configure aynan shu nomzodda media turlarini, oqimlarni va ishga tushishni sinaydi.
    // Chaqiruvchi interfeyslarni vaqtincha ishlatadi; muvaffaqiyatdan keyin butun obyektga egalik qiladi.
    internal static unsafe MfHardware? TryOpen(int startIndex, Action<MfHardware> configure,
        CancellationToken token = default)
    {
        ArgumentNullException.ThrowIfNull(configure);
        ArgumentOutOfRangeException.ThrowIfNegative(startIndex);
        token.ThrowIfCancellationRequested();
        if (startIndex >= MaxCandidates) return null;

        MfSoftware.StartPlatform();
        MfHardware? selected = null;
        nint array = 0;
        uint count = 0;
        try
        {
            var input = new RegisterTypeInfo { GuidMajorType = MediaTypeGuids.Video, GuidSubtype = VideoFormatGuids.NV12 };
            var output = new RegisterTypeInfo { GuidMajorType = MediaTypeGuids.Video, GuidSubtype = VideoFormatGuids.H264 };
            const uint flags = (uint)(EnumFlag.EnumFlagHardware | EnumFlag.EnumFlagSortandfilter);
            try { MFTEnumEx(TransformCategoryGuids.VideoEncoder, flags, input, output, out array, out count); }
            catch (SharpGenException) { token.ThrowIfCancellationRequested(); return null; }

            token.ThrowIfCancellationRequested();
            if (array == 0) return null;
            var entries = (nint*)array;
            for (int i = startIndex; i < Math.Min(count, MaxCandidates); i++)
            {
                token.ThrowIfCancellationRequested();
                if (entries[i] == 0) continue;
                var candidate = new MfHardware(new IMFActivate(entries[i]), i + 1);
                entries[i] = 0; // MFTEnumEx bergan bitta COM havolasi endi candidate'ga tegishli.
                try
                {
                    candidate.Activate();
                    token.ThrowIfCancellationRequested();
                    configure(candidate);
                    token.ThrowIfCancellationRequested();
                    candidate.ownsPlatform = true;
                    selected = candidate;
                    return selected;
                }
                catch (Exception error) when (error is SharpGenException or COMException or NotSupportedException
                    or InvalidDataException or TimeoutException)
                {
                    token.ThrowIfCancellationRequested();
                }
                finally { if (selected == null) candidate.Dispose(); }
            }
            token.ThrowIfCancellationRequested();
            return null;
        }
        finally
        {
            // Chegaradan keyingi va tanlanmagan IMFActivate havolalari ham bizga topshirilgan.
            try
            {
                if (array != 0)
                {
                    var entries = (nint*)array;
                    for (uint i = 0; i < count; i++)
                        if (entries[i] != 0) Marshal.Release(entries[i]);
                }
            }
            finally
            {
                Marshal.FreeCoTaskMem(array);
                if (selected == null) MfSoftware.StopPlatform();
            }
        }
    }

    private void Activate()
    {
        Transform = activation.ActivateObject<IMFTransform>()
            ?? throw new NotSupportedException("Aktivator apparat transformini qaytarmadi.");
        using var attributes = Transform.Attributes
            ?? throw new NotSupportedException("Apparat transformining atributlari yo‘q.");
        if (attributes.GetUInt32(TransformAttributeKeys.TransformAsync) == 0)
            throw new NotSupportedException("Apparat kodlovchisi asinxron rejimni tasdiqlamadi.");
        attributes.Set(TransformAttributeKeys.TransformAsyncUnlock, 1u).CheckError();
        MfSoftware.TrySetEncoderLowLatency(Transform);
        Events = Transform.QueryInterface<IMFMediaEventGenerator>()
            ?? throw new NotSupportedException("Apparat transformining hodisalar interfeysi yo‘q.");
        GpuInput = MfGpuInput.TryBind(Transform, activation);
    }

    public void Dispose()
    {
        if (disposed) return;
        if (owner != Environment.CurrentManagedThreadId)
            throw new InvalidOperationException("Apparat kodlovchisini egasi bo‘lgan MTA oqimida yoping.");
        disposed = true;
        try
        {
            // Avval drayver hodisalar navbatini yopadi, keyin havolalar, oxirida D3D menejeri bo‘shatiladi.
            using var gpu = GpuInput;
            using var active = activation;
            using var transform = Transform;
            using var events = Events;
            if (transform != null && active.ShutdownObject().Failure)
            {
                // Aktivator yopolmasa, asinxron MFT ning IMFShutdown interfeysidan foydalanamiz.
                using var shutdown = transform.QueryInterfaceOrNull<IMFShutdown>();
                try { shutdown?.Shutdown(); }
                catch (SharpGenException) { /* Drayver allaqachon yopilgan bo‘lishi mumkin. */ }
            }
        }
        finally { if (ownsPlatform) MfSoftware.StopPlatform(); }
    }
}
