/**
 * Keep the Fellow JWT behind a long-lived access token fresh WITHOUT KV writes.
 *
 * Our access tokens live 30 days, but the Fellow JWT inside them lives only
 * ~15 minutes. Before 0.8.0 the access token's lifetime tracked the JWT, so
 * every connected Claude refreshed every ~15 minutes and each refresh grant
 * wrote 2 KV keys and deleted 1 — ~600 writes/day, most of the account's
 * free 1,000/day.
 *
 * Now the access-token record in KV is written once and never touched on the
 * request path. When its stored JWT has expired we mint a fresh one from
 * Fellow's (non-rotating) refresh token and keep it only in memory and in the
 * colo's Cache API, neither of which counts against KV limits. Losing the
 * cached copy just costs one more Fellow refresh call.
 */

import { FellowApiError, FellowClient } from "../fellow-api.js";
import { AccessTokenRecord, Env, putAccessToken, sha256Hex } from "./kv.js";

const SKEW_SEC = 60; // treat a JWT as expired a minute early
const MEMO_MAX = 500;
const memo = new Map<string, { jwt: string; exp: number }>();

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

function usable(exp: number | null): exp is number {
  return exp !== null && exp - SKEW_SEC > nowSec();
}

function cacheUrl(key: string): string {
  return `https://aiden-mcp.internal/fellow-jwt/${key}`;
}

/**
 * A Fellow JWT that is valid now, for an access token we have already
 * validated. Returns null when Fellow refuses the refresh (refresh token
 * revoked or expired, e.g. the user changed their Fellow password): the
 * caller treats that as an expired session.
 */
export async function currentFellowJwt(
  env: Env,
  accessToken: string,
  record: AccessTokenRecord,
): Promise<string | null> {
  if (usable(FellowClient.jwtExpiry(record.fellow_jwt))) return record.fellow_jwt;
  if (!record.fellow_refresh) return null;

  const key = await sha256Hex(accessToken);

  const m = memo.get(key);
  if (m && usable(m.exp)) return m.jwt;

  const cache = caches.default;
  const hit = await cache.match(cacheUrl(key));
  if (hit) {
    const jwt = await hit.text();
    const exp = FellowClient.jwtExpiry(jwt);
    if (usable(exp)) {
      remember(key, jwt, exp);
      return jwt;
    }
  }

  let fresh: { accessToken: string; refreshToken: string };
  try {
    fresh = await FellowClient.refresh(record.fellow_jwt, record.fellow_refresh);
  } catch (err) {
    // 4xx: Fellow says the refresh token is dead. Anything else (5xx,
    // network) is transient: surface it as an error, don't end the session.
    const status = err instanceof FellowApiError ? (err.status ?? 0) : 0;
    if (status >= 400 && status < 500) return null;
    throw err;
  }

  const exp = FellowClient.jwtExpiry(fresh.accessToken) ?? nowSec() + 600;
  remember(key, fresh.accessToken, exp);
  await cache.put(
    cacheUrl(key),
    new Response(fresh.accessToken, {
      headers: { "Cache-Control": `private, max-age=${Math.max(60, exp - nowSec() - SKEW_SEC)}` },
    }),
  );

  // Fellow has never been seen to rotate its refresh token. If it ever does,
  // persist the new one (a rare write) so the next renewal still works.
  if (fresh.refreshToken !== record.fellow_refresh) {
    await putAccessToken(env, accessToken, {
      ...record,
      fellow_jwt: fresh.accessToken,
      fellow_refresh: fresh.refreshToken,
    });
  }

  return fresh.accessToken;
}

function remember(key: string, jwt: string, exp: number): void {
  if (memo.size >= MEMO_MAX) memo.clear();
  memo.set(key, { jwt, exp });
}
