using System.Drawing.Imaging;
using System.Runtime.InteropServices;

namespace NetSchool.Student.Windows;

internal sealed class VideoSurface : Control
{
    private readonly WatchFrames frames;
    private IDisposable? repaint;

    // `waiting`: birinchi kadrgacha ko'rinadigan matn.
    internal VideoSurface(WatchFrames frames, string waiting)
    {
        this.frames = frames;
        Text = waiting;
        BackColor = Color.Black;
        DoubleBuffered = true;
        ResizeRedraw = true;
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        if (repaint is null)
        {
            // UI oqimining xabar oynasi sirtning HWND'i qayta yaratilganda ham ishlaydi.
            var ui = SynchronizationContext.Current as WindowsFormsSynchronizationContext ?? new WindowsFormsSynchronizationContext();
            repaint = frames.SubscribeRepaint(action => ui.Post(static a => ((Action)a!).Invoke(), action),
                () => { if (IsHandleCreated && !Disposing && !IsDisposed) Invalidate(); });
        }
        else Invalidate(); // HWND yo'q paytda kelgan oxirgi kadr ham chiziladi.
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        base.OnPaint(e);
        var frame = frames.Latest;
        if (Disposing || IsDisposed || frames.Token.IsCancellationRequested) return;
        if (frame is null)
        {
            TextRenderer.DrawText(e.Graphics, Text, Font, ClientRectangle, Color.White,
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter);
            return;
        }
        if (ClientSize.Width == 0 || ClientSize.Height == 0) return;
        double scale = Math.Min((double)ClientSize.Width / frame.Width, (double)ClientSize.Height / frame.Height);
        int width = Math.Max(1, (int)Math.Round(frame.Width * scale));
        int height = Math.Max(1, (int)Math.Round(frame.Height * scale));
        var dest = new Rectangle((ClientSize.Width - width) / 2, (ClientSize.Height - height) / 2, width, height);
        var pinned = GCHandle.Alloc(frame.Pixels, GCHandleType.Pinned);
        try
        {
            using var image = new Bitmap(frame.Width, frame.Height, frame.Width * 4, PixelFormat.Format32bppRgb,
                pinned.AddrOfPinnedObject());
            e.Graphics.DrawImage(image, dest, 0, 0, frame.Width, frame.Height, GraphicsUnit.Pixel);
        }
        finally { pinned.Free(); }
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) repaint?.Dispose();
        base.Dispose(disposing);
    }
}
