using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;

// UI hubga ulanmaydi: `NetSchool.Student.dll` ning havolalarida HTTP va WebSocket yo'q (hub bilan faqat xizmat gaplashadi,
// namoyish trafigi `NetSchool.Media.exe` orqali o'tadi).
internal static class ReferenceChecks
{
    internal static int Run(string assemblyPath)
    {
        using var stream = File.OpenRead(assemblyPath);
        using var pe = new PEReader(stream);
        var reader = pe.GetMetadataReader();
        var references = reader.AssemblyReferences.Select(h => reader.GetString(reader.GetAssemblyReference(h).Name)).Order().ToArray();
        Console.WriteLine($"havolalar: {string.Join(", ", references)}");
        CheckKit.Require(references.Contains("NetSchool.Device") && references.Contains("System.Windows.Forms"), "havolalar o'qildi (NetSchool.Device va WinForms ijobiy nazorat)");
        foreach (var banned in new[] { "System.Net.Http", "System.Net.WebSockets", "System.Net.WebSockets.Client" })
            CheckKit.Require(!references.Contains(banned), $"{Path.GetFileName(assemblyPath)} havolalarida {banned} yo'q");
        return 0;
    }
}
