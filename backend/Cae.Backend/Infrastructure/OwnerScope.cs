using Cae.Data;

namespace Cae.Backend.Infrastructure;

/// <summary>
/// The owner the database filters on (planning/13 §4). Inside a request: the signed-in account (cookie, OAuth or
/// personal token); anonymous requests see nothing. Worker callbacks (<c>/internal</c>, guarded by the internal key)
/// and code outside a request (startup jobs, background services) see every account's rows.
/// </summary>
public sealed class HttpOwnerScope(IHttpContextAccessor accessor) : IOwnerScope
{
    private Guid? _actingAs;
    private bool _system;

    public Guid? OwnerId => _actingAs ?? UserClaims.UserId(accessor.HttpContext?.User);

    public bool Bypass => _system || (_actingAs is null
        && (accessor.HttpContext is not { } http || http.Request.Path.StartsWithSegments("/internal")));

    /// <summary>Acts for <paramref name="ownerId"/> until disposed (e.g. creating the samples of a new account).</summary>
    public IDisposable ActAs(Guid ownerId)
    {
        var previous = _actingAs;
        _actingAs = ownerId;
        return new Restore(() => _actingAs = previous);
    }

    /// <summary>Sees and writes every account's rows until disposed: data migration jobs started from a request.</summary>
    public IDisposable AsSystem()
    {
        var previous = _system;
        _system = true;
        return new Restore(() => _system = previous);
    }

    private sealed class Restore(Action undo) : IDisposable
    {
        public void Dispose() => undo();
    }
}
