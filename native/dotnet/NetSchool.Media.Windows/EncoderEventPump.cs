using System.Diagnostics;

namespace NetSchool.Media.Windows;

internal enum EncoderEvent { None, NeedInput, HaveOutput, DrainComplete, Other }

internal sealed class EncoderEventPump(Func<EncoderEvent> poll, CancellationToken token)
{
    private int credits;

    internal void WaitForInput(Action readOutput) => Pump(readOutput, draining: false, () => credits > 0);

    internal void BeforeInput(Action readOutput)
    {
        WaitForInput(readOutput);
        credits--;
    }

    internal void AfterInput(Action readOutput)
    {
        bool produced = false;
        Pump(() => { readOutput(); produced = true; }, draining: false, () => credits > 0 || produced);
    }

    internal void Drain(Action readOutput)
    {
        credits = 0;
        Pump(readOutput, draining: true, () => false);
    }

    private void Pump(Action readOutput, bool draining, Func<bool> ready)
    {
        long start = Stopwatch.GetTimestamp();
        int count = 0;
        while (true)
        {
            token.ThrowIfCancellationRequested();
            if (Stopwatch.GetElapsedTime(start) >= TimeSpan.FromSeconds(1) || count >= 128)
                throw new TimeoutException("Apparat kodlovchisining hodisalar navbati javob bermadi.");
            switch (poll())
            {
                case EncoderEvent.None:
                    if (ready()) return;
                    token.WaitHandle.WaitOne(2);
                    continue;
                case EncoderEvent.NeedInput:
                    // EOS oldidan navbatga qo‘yilgan kirish so‘rovi drain paytida eskirgan.
                    if (!draining && ++credits > H264Encoder.MaxDelayedFrames)
                        throw new InvalidDataException("MFT kirish so‘rovlari chegaradan oshdi.");
                    break;
                case EncoderEvent.HaveOutput:
                    readOutput();
                    break;
                case EncoderEvent.DrainComplete:
                    if (draining) return;
                    throw new InvalidDataException("MFT kutilmagan drain hodisasini berdi.");
            }
            count++;
        }
    }
}
