"""Spot credential-shaped query parameters in a source URL.

The spec forbids a map document from embedding credentials and asks clients to
warn when a source URL carries credential-shaped query parameters — on open,
so a reader knows a shared document may carry someone's secret, and on save,
so an editor does not write one. It is a heuristic and a warning only: a false
positive must not cost the reader the map.
"""

from __future__ import annotations

from urllib.parse import parse_qsl, urlsplit

# The parameter names the spec lists, matched case-insensitively.
CREDENTIAL_PARAMS = (
    "key",
    "api_key",
    "apikey",
    "token",
    "access_token",
    "sig",
    "signature",
    "sv",
    "se",
    "st",
    "x-amz-signature",
)


def credential_params(href: str | None) -> tuple[str, ...]:
    """Return the credential-shaped query parameters of ``href``, in order."""
    if not href:
        return ()
    query = urlsplit(href).query
    if not query:
        return ()
    found: list[str] = []
    for name, _value in parse_qsl(query, keep_blank_values=True):
        if name.lower() in CREDENTIAL_PARAMS and name not in found:
            found.append(name)
    return tuple(found)


def warning(href: str | None, *, saving: bool = False) -> str | None:
    """Return the warning for a URL that looks like it carries a credential."""
    names = credential_params(href)
    if not names:
        return None
    listed = ", ".join(repr(name) for name in names)
    if saving:
        return (
            f"The source URL carries credential-shaped query parameters ({listed}). A map "
            "document must not embed credentials: move the secret into QGIS's own settings and "
            "declare source.auth instead."
        )
    return (
        f"The source URL carries credential-shaped query parameters ({listed}). A map document "
        "must not embed credentials, so this one may be carrying someone's secret."
    )
