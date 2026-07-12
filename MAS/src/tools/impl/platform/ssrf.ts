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
 * Because dns.lookup() returns the literal for an IP-literal host, a bare
 * private IP (http://169.254.169.254/...) is caught by the exact same address
 * check as a hostname that resolves privately (http://internal.example/...).
 * The caller re-runs this check on EVERY redirect hop.
 *
 * KNOWN LIMITATION (acceptable for this phase): we resolve-then-fetch by
 * hostname, so a determined DNS-rebinding attacker could return a public address
 * to this check and a private one to the actual fetch. Closing that fully means
 * pinning the connection to the vetted IP (which breaks TLS SNI / cert
 * validation for https) and is deferred; re-checking each hop is the phase-2
 * bar.
 */
import { lookup } from 'node:dns/promises';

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

/** IPv6 private/reserved ranges: ::1 (loopback), :: (unspecified), fc00::/7
 *  (unique-local), fe80::/10 (link-local), and any IPv4-mapped/compat address
 *  (delegated to the IPv4 check). */
function ipv6IsBlocked(addr: string): boolean {
  let a = addr.toLowerCase();
  const zone = a.indexOf('%');
  if (zone >= 0) a = a.slice(0, zone); // strip scope id (fe80::1%eth0)

  // IPv4-mapped (::ffff:1.2.3.4) or IPv4-compatible (::1.2.3.4) -> reuse v4 rules.
  const v4 = a.match(/(?:^|:)((?:\d{1,3}\.){3}\d{1,3})$/);
  if (v4) return ipv4IsBlocked(v4[1]);

  if (a === '::1') return true; // loopback
  if (a === '::') return true; // unspecified
  if (a === 'fc00' || a.startsWith('fc') || a.startsWith('fd')) return true; // fc00::/7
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
    const v4 = a.match(/(?:^|:)((?:\d{1,3}\.){3}\d{1,3})$/);
    return v4 ? v4[1].startsWith('127.') : false;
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

  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) {
    return { ok: false, error: `Refusing to fetch "${host}": localhost is not allowed.` };
  }

  const addresses = await lookup(host, { all: true }); // throws on resolution failure
  if (addresses.length === 0) {
    return { ok: false, error: `Could not resolve host "${host}".` };
  }

  const port = u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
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
