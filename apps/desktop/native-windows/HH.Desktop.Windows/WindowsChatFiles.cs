using System;
using System.IO;
using System.Text.Json;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Media.Imaging;
using Windows.Storage;
using Windows.System;

namespace HH.Desktop.Windows;

internal static class WindowsChatFiles
{
    internal static async Task Act(InstalledRuntime runtime, string input, Func<bool> current)
    {
        using var json = JsonDocument.Parse(input);
        var args = json.RootElement;
        var identity = args.GetProperty("identity").GetString();
        var method = args.GetProperty("method").GetString();
        if (method == "copyImage") {
            await runtime.RequireIdentity(identity, default);
            if (!current()) throw new OperationCanceledException();
            var encoded = args.GetProperty("base64");
            const int limit = 20 * 1024 * 1024;
            if (encoded.GetString() is not { Length: > 0 and <= limit * 4 / 3 + 4 } ||
                args.GetProperty("mimeType").GetString() is not ("image/png" or "image/jpeg" or "image/gif" or "image/webp"))
                throw new InvalidDataException();
            using var stream = new MemoryStream(encoded.GetBytesFromBase64());
            if (stream.Length > limit) throw new InvalidDataException();
            var bitmap = BitmapFrame.Create(stream, BitmapCreateOptions.None, BitmapCacheOption.OnLoad);
            Clipboard.SetImage(bitmap);
            return;
        }
        var path = args.GetProperty("path").GetString();
        if (path is not { Length: > 0 and <= 8192 } || method is not
            ("openLocalFile" or "revealLocalFile"))
            throw new InvalidDataException();
        var query = "?path=" + Uri.EscapeDataString(path);
        if (args.TryGetProperty("attachmentId", out var attachment)) {
            if (args.TryGetProperty("conversationId", out _)) throw new InvalidDataException();
            query += "&attachmentId=" + Uri.EscapeDataString(attachment.GetString()!);
        } else if (args.TryGetProperty("conversationId", out var conv)) {
            query += "&conversationId=" + Uri.EscapeDataString(conv.GetString()!);
            var key = args.TryGetProperty("messageId", out _) ? "messageId" :
                args.TryGetProperty("runId", out _) ? "runId" : "artifactId";
            query += "&" + key + "=" + Uri.EscapeDataString(args.GetProperty(key).GetString()!);
        }
        var response = await runtime.Request("/windows-host/file" + query, identity, null, default);
        var value = response.GetString() ?? throw new InvalidDataException();
        var file = await StorageFile.GetFileFromPathAsync(value);
        var folder = method == "revealLocalFile" ? await file.GetParentAsync() : null;
        await runtime.RequireIdentity(identity, default);
        if (!current()) throw new OperationCanceledException();
        if (method == "revealLocalFile") {
            var options = new FolderLauncherOptions();
            options.ItemsToSelect.Add(file);
            if (folder == null || !await Launcher.LaunchFolderAsync(folder, options)) throw new IOException();
        } else if (!await Launcher.LaunchFileAsync(file)) throw new IOException();
    }
}
