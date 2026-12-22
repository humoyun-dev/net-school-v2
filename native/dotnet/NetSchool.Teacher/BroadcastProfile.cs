using System.Text.Json;
using NetSchool.Client;

namespace NetSchool.Teacher;

internal sealed record BroadcastProfile(int Width, int Height, int Fps)
{
    public static IReadOnlyList<BroadcastProfile> Choices { get; } =
        [new(1280, 720, 15), new(1920, 1080, 30)];

    public override string ToString() => $"{Height}p · {Fps} kadr/s";

    // `NetSchool.Media.exe` ning birinchi bloki. Shu faylda: portativ tekshiruv WPF li TeacherBroadcast ni kompilyatsiya qilmaydi.
    public byte[] PublishHello(Uri origin, TeacherShow grant) => JsonSerializer.SerializeToUtf8Bytes(new {
        origin = origin.GetLeftPart(UriPartial.Authority), url = grant.Url.GetLeftPart(UriPartial.Authority),
        room = grant.ShowId.ToString("D"), role = "publish", token = grant.Token, fps = Fps,
        keyframeFeedback = true, clockOffsetMs = grant.ClockOffsetMs
    });
}
