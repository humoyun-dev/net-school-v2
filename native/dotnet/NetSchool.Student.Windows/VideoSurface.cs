using System.Drawing.Imaging;
using System.Runtime.InteropServices;

namespace NetSchool.Student.Windows;

internal sealed class VideoSurface : Control
{
    private readonly WatchFrames frames;
    private readonly System.Windows.Forms.Timer refresh = new() { Interval = 33 };

    internal VideoSurface(WatchFrames frames)
    {
        this.frames = frames;
        BackColor = Color.Black;
        DoubleBuffered = true;
        ResizeRedraw = true;
        refresh.Tick += (_, _) => { if (frames.TakeRepaint()) Invalidate(); };
        refresh.Start();
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        base.OnPaint(e);
        if (frames.Latest is not { } frame)
        {
            if (!frames.Token.IsCancellationRequested)
                TextRenderer.DrawText(e.Graphics, "Birinchi kadr kutilmoqda…", Font, ClientRectangle, Color.White,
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
        if (disposing) refresh.Dispose();
        base.Dispose(disposing);
    }
}
