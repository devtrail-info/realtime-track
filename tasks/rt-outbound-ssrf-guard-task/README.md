# Task: rt-outbound-ssrf-guard-task

Your webhook provider calls any URL a customer types in. Without a guard, someone registers
`http://169.254.169.254/latest/meta-data/` or a name that points at your internal admin service, and your dispatcher
fetches it for them from inside your network. That is SSRF (server-side request forgery). You write the guard every
outbound webhook goes through.

Needs Docker: no

## What you have

`src/guard.ts` declares `BlockedUrlError` (code `ERR_BLOCKED_URL`), the dependency types and three functions. The
starter `sendWebhook` calls `fetch` on whatever it is given.

## What to do

1. **`isBlockedAddress(ip)`** is `true` for every address a webhook must never reach:

   | Range | What it is |
   |---|---|
   | `0.0.0.0/8` | "this network" (`0.0.0.0` reaches your own machine) |
   | `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` | private networks |
   | `100.64.0.0/10` | carrier-grade NAT |
   | `192.0.0.0/24`, `198.18.0.0/15` | IETF protocol assignments, benchmarking networks |
   | `127.0.0.0/8`, `::1` | loopback |
   | `169.254.0.0/16`, `fe80::/10` | link-local (cloud metadata services live here) |
   | `224.0.0.0/4`, `240.0.0.0/4` (includes `255.255.255.255`), `ff00::/8` | multicast, reserved, broadcast |
   | `::` | unspecified |
   | `fc00::/7` | IPv6 unique local (private) |
   | `::ffff:a.b.c.d` | an IPv4 address written as IPv6: check the IPv4 part (`::ffff:7f00:1` is `127.0.0.1`) |
   | `::ffff:0:a.b.c.d`, `::a.b.c.d`, `64:ff9b::a.b.c.d`, `2002:AABB:CCDD::/48` | IPv4-translated, IPv4-compatible, NAT64 and 6to4 forms: they carry an IPv4 address (for 6to4 in groups 2-3, `2002:a00:1::` holds `10.0.0.1`); check that address |

   Anything that isn't an IP address at all is blocked too. Compare numbers, not text: `172.32.0.1` is public.
2. **`checkUrl(raw)`** parses with `new URL()` and throws `BlockedUrlError` for: an invalid URL, any scheme other
   than `http:` and `https:`, a user name or password in the URL, and the host `localhost` or any `*.localhost` (a trailing dot, `localhost.`, is the same name). It
   returns the `URL`.
3. **`sendWebhook(url, { body, headers }, deps)`** sends one POST:
   - Check the URL. If the host is an IP address (the URL parser has already normalized spellings such as
     `2130706433` and `0x7f.1`), check it directly. Otherwise resolve it with `deps.lookup(host)`, **once per call**.
   - If **any** address is blocked (and not listed in `deps.allowAddresses`), throw `BlockedUrlError` before
     connecting.
   - Connect to the address you checked (with `node:http`/`node:https` `request`, `host` set to that address), and
     send the URL's `Host` header (for `https:`, also `servername` so the certificate is checked against the name).
     Never resolve the name a second time.
   - Never follow redirects: a `3xx` is returned like any other answer.
   - Give up after `deps.timeoutMs` (the `signal` option and `AbortSignal.timeout` do it).
   - Keep at most the first 64 KiB of the body: once you have that much, stop reading and destroy the response.
   - Resolve with `{ status, headers, body }` (body as text).

The tests use a fake `lookup`, host names ending in `.test`, and `allowAddresses: ['127.0.0.1']` so the local test
consumer can be reached.

## Rules

- Only `node:` built-ins.
- `npm run typecheck -- rt-outbound-ssrf-guard-task` should be clean too.

## Check your work

```
npm run task -- rt-outbound-ssrf-guard-task
```

When all tests pass, commit and push your branch `task/rt-outbound-ssrf-guard-task`.
