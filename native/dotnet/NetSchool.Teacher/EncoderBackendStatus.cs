namespace NetSchool.Teacher;

// Enkoder MTA oqimida yozadi, WPF esa shu namoyishning eng so‘nggi holatini o‘qiydi.
internal sealed class EncoderBackendStatus(CancellationToken lifetime, Action changed)
{
    private string? label;
    internal string? Label => lifetime.IsCancellationRequested ? null : Volatile.Read(ref label);

    internal void Observe(bool hardware)
    {
        if (lifetime.IsCancellationRequested) return;
        var current = hardware ? "H.264 apparat enkoderi" : "H.264 dasturiy enkoderi";
        var previous = Interlocked.Exchange(ref label, current);
        // Birinchi qiymat dars qayta tasdiqlanganda profil bilan birga ko‘rsatiladi.
        if (previous != null && previous != current && !lifetime.IsCancellationRequested) changed();
    }
}
