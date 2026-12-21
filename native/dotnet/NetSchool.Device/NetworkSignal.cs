using System.Net.NetworkInformation;

namespace NetSchool.Device;

// Tarmoq o'zgardi (kabel qaytdi, manzil almashdi): uzilgan sikllar kutmasdan qayta uriniladi.
public interface INetworkSignal
{
    event Action? Changed;
}

// OS hodisalari (BCL, platformaga bog'lanmagan): manzil o'zgardi yoki tarmoq paydo bo'ldi. Statik hodisalarga obuna bo'ladi: egasi `Dispose` qiladi.
// shortcut: Wi-Fi'ning har manzil o'zgarishi (DHCP yangilanishi) ham signal beradi, bu bitta ortiqcha heartbeat; yo'qolgan hodisadan afzal.
public sealed class SystemNetworkSignal : INetworkSignal, IDisposable
{
    public event Action? Changed;

    public SystemNetworkSignal()
    {
        NetworkChange.NetworkAddressChanged += OnAddress;
        NetworkChange.NetworkAvailabilityChanged += OnAvailability;
    }

    private void OnAddress(object? sender, EventArgs e) => Raise();

    private void OnAvailability(object? sender, NetworkAvailabilityEventArgs e)
    {
        if (e.IsAvailable) Raise();
    }

    // Tinglovchi xatosi OS oqimiga chiqmasin.
    private void Raise()
    {
        try { Changed?.Invoke(); }
        catch (Exception) { }
    }

    public void Dispose()
    {
        NetworkChange.NetworkAddressChanged -= OnAddress;
        NetworkChange.NetworkAvailabilityChanged -= OnAvailability;
    }
}
