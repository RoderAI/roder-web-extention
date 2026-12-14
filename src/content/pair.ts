/// <reference types="chrome" />

// =============================================================================
// 1-click auto-pairing content script.
//
// roder's app-server serves a `/pair` page whose URL fragment carries a
// base64url-encoded `{ endpoint, token }` payload. The token lives only in the
// fragment, so the server never sees it. When this script runs on that page it
// decodes the payload, validates the endpoint points at the same local
// WebSocket, then tells the background worker to configure and
// connect. It then strips the token from the visible URL and updates the page.
//
// Everything is wrapped in try/catch — a malformed or hostile fragment must
// never throw; we simply ignore it.
// =============================================================================

const PAIR_MARKER = 'roder-pair=';

/** Decode a base64url (no padding) string into a UTF-8 string. */
function base64UrlDecode(value: string): string {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function markPaired(): void {
  const status = document.getElementById('roder-pair-status');
  if (status) {
    status.textContent = '✓ Paired with Roder — you can close this tab.';
  }
}

function autoPair(): void {
  try {
    const hash = location.hash.startsWith('#') ? location.hash.slice(1) : location.hash;
    if (!hash.includes(PAIR_MARKER)) return;

    // The marker may be one of several `&`-joined fragment params.
    const raw = hash
      .split('&')
      .map((part) => part.trim())
      .find((part) => part.startsWith(PAIR_MARKER));
    if (!raw) return;

    const encoded = raw.slice(PAIR_MARKER.length);
    if (!encoded) return;

    const decoded = base64UrlDecode(encoded);
    const payload = JSON.parse(decoded) as { endpoint?: unknown; token?: unknown };
    const endpoint = typeof payload.endpoint === 'string' ? payload.endpoint : '';
    const token = typeof payload.token === 'string' ? payload.token : '';
    if (!endpoint || !token) return;

    // Validate the endpoint before doing anything — silently ignore otherwise.
    if (location.pathname !== '/pair' ||
        endpoint !== 'ws://' + location.host || !document.getElementById('roder-pair-status')) return;

    void chrome.runtime.sendMessage({
      type: 'connect', settings: { endpoint, token },
    }).then(response => { if (response?.ok) markPaired(); }).catch(() => {});

    // Strip the token from the visible URL so it is not left in history/address bar.
    history.replaceState(null, '', location.pathname);
  } catch {
    // Never throw from a pairing attempt; a bad fragment is simply ignored.
  }
}

autoPair();
