/**
 * CIMD metadata fetch transport.
 *
 * The @better-auth/cimd plugin requires a transport matching
 * `ClientMetadataResourceFetch = (input: RequestInfo | URL, init?: RequestInit) =>
 * Awaitable<Response>`. Standard Workers `fetch` cannot guarantee "resolve the
 * hostname exactly once, reject RFC 6890 special-use addresses, pin the approved
 * address, refuse redirects" (cimd.d.mts), so we implement what `fetch` allows
 * and document the gap:
 *
 * - HTTPS only ✅
 * - Reject literal/special-use IPs (hostname check) ✅
 * - Refuse redirects 301/302/303/307/308 ✅ (redirect: "manual" + status check)
 * - Allow 304 Not Modified ✅ (CIMD revalidates with If-None-Match)
 * - Size cap ✅
 * - Timeout ✅
 *
 * Cannot guarantee with fetch: single DNS resolution + address pinning.
 */

const PRIVATE_IP_REGEXES = [
  /^0\./,
  /^10\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
  /^127\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2[0-9]|3[0-1])\./,
  /^192\.168\./,
  /^::1$/,
  /^fe80:/i,
  /^fc00:/i,
  /^fd[0-9a-f]{2}:/i,
];

export async function fetchClientMetadataResource(
  input: RequestInfo | URL,
  init?: RequestInit,
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  const url = input instanceof URL ? input : new URL(String(input));

  // HTTPS only
  if (url.protocol !== "https:") {
    throw new Error("CIMD: HTTPS required");
  }

  // Reject embedded credentials (https://user:pass@host/...)
  if (url.username || url.password) {
    throw new Error("CIMD: URL credentials not allowed");
  }

  const rawHostname = url.hostname.toLowerCase();
  const hostname =
    rawHostname.startsWith("[") && rawHostname.endsWith("]")
      ? rawHostname.slice(1, -1)
      : rawHostname;

  // Reject localhost & loopback
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "127.0.0.1" ||
    hostname === "::1"
  ) {
    throw new Error("CIMD: localhost not allowed");
  }

  // Reject special-use / internal domains
  if (hostname.endsWith(".local") || hostname.endsWith(".internal")) {
    throw new Error("CIMD: internal / .local host not allowed");
  }

  // Reject literal IPv4 and IPv6 addresses
  if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname) || /^\d+$/.test(hostname)) {
    throw new Error("CIMD: literal IPv4 not allowed");
  }
  if (rawHostname.startsWith("[") || hostname.includes(":")) {
    throw new Error("CIMD: literal IPv6 not allowed");
  }
  if (PRIVATE_IP_REGEXES.some((re) => re.test(hostname))) {
    throw new Error("CIMD: private / special-use IP not allowed");
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);
  try {
    const headers = new Headers(init?.headers);
    if (!headers.has("Accept")) {
      headers.set("Accept", "application/json");
    }
    const res = await fetchImpl(String(url), {
      ...init,
      signal: controller.signal,
      redirect: "manual",
      headers,
    });

    // Block redirects: 301, 302, 303, 307, 308
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      throw new Error(`CIMD: redirect ${res.status} not allowed`);
    }

    // Allow 304 Not Modified — CIMD revalidates cached docs with If-None-Match
    if (res.status === 304) {
      return res;
    }

    if (!res.ok) throw new Error(`CIMD: ${res.status}`);

    const text = await res.text();
    if (text.length > 100_000) throw new Error("CIMD: response too large");

    // Return a fresh Response so the plugin can read the body itself.
    const responseHeaders = new Headers();
    responseHeaders.set("content-type", res.headers.get("content-type") ?? "application/json");
    for (const h of ["etag", "cache-control", "last-modified", "expires"]) {
      const v = res.headers.get(h);
      if (v) responseHeaders.set(h, v);
    }
    return new Response(text, {
      status: res.status,
      headers: responseHeaders,
    });
  } finally {
    clearTimeout(timeout);
  }
}
