using System.Buffers.Binary;
using System.Runtime.Versioning;
using SharpGen.Runtime;
using Vortice;
using Vortice.Direct3D;
using Vortice.Direct3D11;
using Vortice.DXGI;
using Vortice.MediaFoundation;
using static Vortice.MediaFoundation.MediaFactory;
using Keys = Vortice.MediaFoundation.TransformAttributeKeys;

namespace NetSchool.Media.Windows;

[SupportedOSPlatform("windows")]
internal sealed class MfGpuInput : IDisposable
{
    private static readonly Guid AdapterLuid = new("1d39518c-e220-4da8-a07f-ba172552d6b1");
    private readonly IMFDXGIDeviceManager manager;
    private IMFVideoSampleAllocatorEx? allocator;
    private byte[]? nv12;

    private MfGpuInput(IMFDXGIDeviceManager manager) => this.manager = manager;

    internal static MfGpuInput? TryBind(IMFTransform transform, IMFActivate activation)
    {
        IMFDXGIDeviceManager? manager = null;
        try
        {
            using var attributes = transform.Attributes;
            if (attributes.GetUInt32(Keys.D3D11Aware, out uint aware).Failure || aware == 0) return null;
            using var adapter = FindAdapter(activation);
            if (adapter == null) return null;
            D3D11.D3D11CreateDevice(adapter, DriverType.Unknown, DeviceCreationFlags.VideoSupport,
                [FeatureLevel.Level_11_1, FeatureLevel.Level_11_0], out var device).CheckError();
            if (device == null) return null;
            using (device)
            {
                using var threads = device.QueryInterface<ID3D11Multithread>();
                threads.SetMultithreadProtected(true);
                manager = MFCreateDXGIDeviceManager();
                manager.ResetDevice(device).CheckError();
            }
            var result = new MfGpuInput(manager);
            transform.ProcessMessage(TMessageType.MessageSetD3DManager, (nuint)manager.NativePointer);
            manager = null; // Endi MFT va sessiya qurilma menejerini o‘zlarida saqlaydi.
            return result;
        }
        catch (SharpGenException) { return null; }
        finally { manager?.Dispose(); }
    }

    private static IDXGIAdapter1? FindAdapter(IMFActivate activation)
    {
        using var factory = DXGI.CreateDXGIFactory1<IDXGIFactory4>();
        if (activation.GetBlobSize(AdapterLuid, out uint size).Success)
        {
            if (size != 8) return null;
            Span<byte> id = stackalloc byte[8];
            activation.GetBlob(AdapterLuid, id).CheckError();
            var luid = new Luid(BinaryPrimitives.ReadUInt32LittleEndian(id), BinaryPrimitives.ReadInt32LittleEndian(id[4..]));
            return factory.EnumAdapterByLuid<IDXGIAdapter1>(luid);
        }

        // LUID berilmagan va bir nechta GPU bo‘lsa, boshqa adapterning sirtini kodekka uzatmaymiz.
        IDXGIAdapter1? only = null;
        try
        {
            for (uint i = 0; ; i++)
            {
                var result = factory.EnumAdapters1(i, out var candidate);
                if (result == Vortice.DXGI.ResultCode.NotFound) break;
                result.CheckError();
                using (candidate)
                {
                    if ((candidate.Description1.Flags & AdapterFlags.Software) != 0) continue;
                    if (only != null) return null;
                    only = candidate.QueryInterface<IDXGIAdapter1>();
                }
            }
            var selected = only;
            only = null;
            return selected;
        }
        finally { only?.Dispose(); }
    }

    internal IMFSample CreateSample(ReadOnlySpan<byte> bgra, int stride, int width, int height,
        IMFTransform transform, int inputStreamId)
    {
        if (allocator == null)
        {
            using var input = transform.GetInputCurrentType(inputStreamId);
            using var options = MFCreateAttributes(1);
            uint flags = (uint)BindFlags.VideoEncoder;
            try
            {
                using var hints = transform.GetInputStreamAttributes(inputStreamId);
                if (hints.GetUInt32(Keys.D3D11Bindflags, out uint required).Success) flags |= required;
            }
            catch (SharpGenException ex) when (ex.ResultCode.Code == unchecked((int)0x80004001)) { } // E_NOTIMPL
            options.Set(Keys.D3D11Bindflags, flags).CheckError();
            allocator = new IMFVideoSampleAllocatorEx(MFCreateVideoSampleAllocatorEx(typeof(IMFVideoSampleAllocatorEx).GUID));
            allocator.SetDirectXManager(manager);
            allocator.InitializeSampleAllocatorEx(2, H264Encoder.MaxDelayedFrames + 1, options, input);
            nv12 = new byte[checked(width * height * 3 / 2)];
        }
        var sample = allocator.AllocateSample();
        try
        {
            using var buffer = sample.GetBufferByIndex(0);
            using var surface = buffer.QueryInterface<IMF2DBuffer>();
            if (surface.ContiguousLength != nv12!.Length) throw new NotSupportedException("GPU sirtining NV12 o‘lchami mos kelmadi.");
            BgraFrames.ToNv12(bgra, stride, width, height, nv12);
            surface.ContiguousCopyFrom(nv12, nv12.Length);
            buffer.CurrentLength = nv12.Length;
            return sample;
        }
        catch { sample.Dispose(); throw; }
    }

    public void Dispose()
    {
        if (nv12 != null) Array.Clear(nv12);
        allocator?.Dispose();
        manager.Dispose();
    }
}
