/**
 * SSRF guard for the fetch_url platform tool — the security core of "the
 * prompt-injection and SSRF door".
 *
 * The rule: a URL may only be fetched if it is http/https AND its host resolves
 * EXCLUSIVELY to public addresses. Any resolved address in a private/reserved
 * range, the literal host "localhost", the platform gateway on loopback, or a
 * non-http(s) scheme is refused with a STRUCTURED error (not a throw) so the
 * model gets a clear signal instead of the run crashing.
 *
 * A bare IP literal (http://169.254.169.254/..., http://[::1]/...) is
 * classified DIRECTLY against the same range rules — no DNS lookup at all
 * (v6 literals arrive from URL.hostname wearing brackets, which dns.lookup
 * cannot resolve; see assertPublicHttpUrl) — while a hostname is resolved and
 * every resolved address checked (http://internal.example/...). The caller
 * re-runs this check on EVERY redirect hop.
 *
 * KNOWN LIMITATION (acceptable for this phase): we resolve-then-fetch by
 * hostname, so a determined DNS-rebinding attacker could return a public address
 * to this check and a private one to the actual fetch. Closing that fully means
 * pinning the connection to the vetted IP (which breaks TLS SNI / cert
 * validation for https) and is deferred; re-checking each hop is the phase-2
 * bar.
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export interface UrlCheckResult {
  ok: boolean;
  /** Present (and human/model-readable) only when ok === false. */
  error?: string;
}

/** IPv4 private/reserved ranges (exactly the set the phase-2 spec enumerates,
 *  plus "malformed => unsafe"). */
function ipv4IsBlocked(addr: string): boolean {
  const parts = addr.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    return true; // unparseable -> treat as unsafe
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8 ("this host")
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local, incl. cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  return false;
}

/**
 * Extract the embedded IPv4 of an IPv4-mapped / IPv4-compatible IPv6 address,
 * in DOTTED form, or null if there is none. Handles BOTH textual forms:
 *   - dotted tail   ::ffff:1.2.3.4 / ::1.2.3.4   (what dns.lookup may return)
 *   - hextet pair   ::ffff:HHHH:HHHH             (what WHATWG `new URL()`
 *                                                 NORMALISES a mapped literal to,
 *                                                 e.g. [::ffff:127.0.0.1] ->
 *                                                 "::ffff:7f00:1")
 * The hextet form is the critical one: without it, a mapped literal such as
 * http://[::ffff:169.254.169.254]/ arrives as "::ffff:a9fe:a9fe", matches none
 * of the v6 range rules, and would sail through the guard onto the embedded
 * IPv4 target (loopback / cloud metadata / RFC1918) on any dual-stack host.
 */
function embeddedIpv4(a: string): string | null {
  const dotted = a.match(/(?:^|:)((?:\d{1,3}\.){3}\d{1,3})$/);
  if (dotted) return dotted[1];
  const hex = a.match(/^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

/** IPv6 private/reserved ranges: ::1 (loopback), :: (unspecified), fc00::/7
 *  (unique-local), fe80::/10 (link-local), and any IPv4-mapped/compat address
 *  (delegated to the IPv4 check). */
function ipv6IsBlocked(addr: string): boolean {
  let a = addr.toLowerCase();
  const zone = a.indexOf('%');
  if (zone >= 0) a = a.slice(0, zone); // strip scope id (fe80::1%eth0)

  // IPv4-mapped/compatible (dotted OR hex-normalised) -> reuse the v4 rules.
  const v4 = embeddedIpv4(a);
  if (v4) return ipv4IsBlocked(v4);

  if (a === '::1') return true; // loopback
  if (a === '::') return true; // unspecified
  if (a.startsWith('fc') || a.startsWith('fd')) return true; // fc00::/7
  // fe80::/10 -> fe80..febf -> hextet prefixes fe8/fe9/fea/feb
  if (/^fe[89ab]/.test(a)) return true;
  return false;
}

function isBlockedAddress(address: string, family: number): boolean {
  return family === 6 ? ipv6IsBlocked(address) : ipv4IsBlocked(address);
}

function isLoopbackAddress(address: string, family: number): boolean {
  if (family === 6) {
    const a = address.toLowerCase();
    if (a === '::1') return true;
    const v4 = embeddedIpv4(a);
    return v4 ? v4.startsWith('127.') : false;
  }
  return address.startsWith('127.');
}

/**
 * Validate a URL for outbound fetching. Returns { ok:true } if safe, or
 * { ok:false, error } if it must be refused. THROWS only on DNS resolution
 * failure (a network-level error the caller may want to retry).
 */
export async function assertPublicHttpUrl(rawUrl: string, gatewayPort: number): Promise<UrlCheckResult> {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return { ok: false, error: `Not a valid URL: "${rawUrl}".` };
  }

  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, error: `Only http and https URLs are allowed (got "${u.protocol}").` };
  }

  // URL.hostname returns IPv6 literals WITH their brackets ("[::1]"). Strip
  // them before any classification: the bracketed form is not a valid input to
  // dns.lookup (it throws ENOTFOUND, which reads as a network error instead of
  // the guard refusing the address) nor to net.isIP.
  let host = u.hostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);

  if (host === 'localhost' || host.endsWith('.localhost')) {
    return { ok: false, error: `Refusing to fetch "${host}": localhost is not allowed.` };
  }

  const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;

  // IP-LITERAL FAST PATH: a bare v4/v6 literal needs no DNS resolution — apply
  // the exact same range rules to it DIRECTLY. (This also fixes v6 literals,
  // which previously reached dns.lookup in bracketed form and threw instead of
  // being classified, and removes a needless lookup for v4 literals.)
  const literalFamily = isIP(host);
  if (literalFamily !== 0) {
    if (isLoopbackAddress(host, literalFamily) && port === gatewayPort) {
      return { ok: false, error: `Refusing to fetch the platform gateway on port ${gatewayPort}.` };
    }
    if (isBlockedAddress(host, literalFamily)) {
      return { ok: false, error: `Refusing to fetch "${host}": it is a private or reserved address.` };
    }
    return { ok: true };
  }

  const addresses = await lookup(host, { all: true }); // throws on resolution failure
  if (addresses.length === 0) {
    return { ok: false, error: `Could not resolve host "${host}".` };
  }

  for (const { address, family } of addresses) {
    // Block the platform's own gateway on loopback, regardless (belt-and-braces:
    // loopback is already blocked below, but this states the intent explicitly).
    if (isLoopbackAddress(address, family) && port === gatewayPort) {
      return { ok: false, error: `Refusing to fetch the platform gateway on port ${gatewayPort}.` };
    }
    if (isBlockedAddress(address, family)) {
      return {
        ok: false,
        error: `Refusing to fetch "${host}": it resolves to a private or reserved address (${address}).`,
      };
    }
  }

  return { ok: true };
}
