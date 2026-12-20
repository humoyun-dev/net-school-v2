namespace NetSchool.Teacher;

internal sealed record BroadcastProfile(int Width, int Height, int Fps)
{
    public static IReadOnlyList<BroadcastProfile> Choices { get; } =
        [new(1280, 720, 15), new(1920, 1080, 30)];

    public override string ToString() => $"{Height}p · {Fps} kadr/s";
}
