namespace NetSchool.Teacher;

// Start yakunlanguncha Stop kelishi mumkin. Oyna ish tugaguncha shu urinishni saqlaydi.
internal sealed class BroadcastRun<T>(CancellationToken token) where T : class, IAsyncDisposable
{
    private T? child;
    private Task? completion;
    private Task closing = Task.CompletedTask;
    private bool authorized;

    public T? Sender => authorized && !token.IsCancellationRequested && completion is { IsCompleted: false }
        ? child : null;

    public async Task RunAsync(Func<Task> verify, Func<CancellationToken, Task<T>> start,
        Func<T, Task> getCompletion, Action onAir, Action<Exception> failed)
    {
        try
        {
            token.ThrowIfCancellationRequested();
            await verify();
            token.ThrowIfCancellationRequested();
            child = await start(token);
            completion = getCompletion(child);
            token.ThrowIfCancellationRequested();
            await verify();
            token.ThrowIfCancellationRequested();
            authorized = true;
            if (Sender != null) onAir();
            await completion.WaitAsync(token);
            token.ThrowIfCancellationRequested();
            throw new InvalidOperationException("Sinfga uzatish kutilmaganda tugadi.");
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (Exception ex) { failed(ex); }
        finally
        {
            authorized = false;
            try { await StopAsync(); }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { }
            catch (Exception ex) { failed(ex); }
        }
    }

    // Stop darhol Submit yo‘lini yopadi; takroriy chaqiruv ayni yopilishni kutadi.
    public Task StopAsync()
    {
        authorized = false;
        if (child is { } value)
        {
            child = null;
            closing = CloseAsync(value);
        }
        return closing;
    }

    private static async Task CloseAsync(T value) => await value.DisposeAsync();
}
