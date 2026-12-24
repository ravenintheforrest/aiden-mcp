/**
 * Weekend Barista bridge: lets Claude log cups, leave feedback and save dialing-in notes for
 * Raven's Weekend Barista iPhone app, and read the app's log back.
 *
 * The app keeps its data in the user's private iCloud, which no server can write to, so this is
 * a small mailbox in KV, scoped to the Fellow account:
 *   wb:in:<user>:<id>   inbox, Claude → app (cups, feedback, notes). Deleted once the app has them.
 *   wb:out:<user>       outbox, app → Claude: a snapshot of recent cups, coffees and notes.
 *
 * <user> is a hash of the Fellow account id read from the Fellow JWT. The app calls /wb/* with
 * its own Fellow access token; the Worker checks that token with Fellow once (cached 10 minutes)
 * before trusting the id inside it. Nothing here stores a password or a token.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { FellowClient } from "./fellow-api.js";
import { Env } from "./oauth/kv.js";

const FELLOW_V2 = "https://l8qtmnc692.execute-api.us-west-2.amazonaws.com/v2";
const INBOX_TTL = 60 * 60 * 24 * 30; // 30 days
const OUTBOX_TTL = 60 * 60 * 24 * 180;

export const BARISTA_TOOLS = ["log_cup", "add_feedback", "add_dial_note", "coffee_log"];

async function sha(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

/** The Fellow account behind a JWT, as a stable hash. Null if the token has no usable id. */
export async function userKey(jwt: string): Promise<string | null> {
  try {
    const part = jwt.split(".")[1].replaceAll("-", "+").replaceAll("_", "/");
    const p = JSON.parse(atob(part + "=".repeat((4 - (part.length % 4)) % 4))) as Record<string, unknown>;
    const id = p.sub ?? p.userId ?? p.user_id ?? p.id ?? p.uid ?? p.email ?? p.username;
    if (id === undefined || id === null || id === "") return null;
    return await sha(`fellow:${String(id)}`);
  } catch {
    return null;
  }
}

/** Checks an app-supplied Fellow token with Fellow itself, then returns its user key. */
async function verifiedUser(env: Env, token: string): Promise<string | null> {
  const cacheKey = `wb:ok:${await sha(token)}`;
  const cached = await env.AIDEN_OAUTH.get(cacheKey);
  if (cached) return cached;
  const r = await fetch(`${FELLOW_V2}/devices?dataType=real`, {
    headers: { Authorization: `Bearer ${token}`, "User-Agent": "Fellow/5 CFNetwork/1568.300.101 Darwin/24.2.0" },
  });
  if (!r.ok) return null;
  const uk = await userKey(token);
  if (uk) await env.AIDEN_OAUTH.put(cacheKey, uk, { expirationTtl: 600 });
  return uk;
}

type InboxItem = { id: string; type: "cup" | "feedback" | "note"; createdAt: string; data: Record<string, unknown> };

async function pushInbox(env: Env, uk: string, type: InboxItem["type"], data: Record<string, unknown>): Promise<string> {
  const id = `${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;
  const item: InboxItem = { id, type, createdAt: new Date().toISOString(), data };
  await env.AIDEN_OAUTH.put(`wb:in:${uk}:${id}`, JSON.stringify(item), { expirationTtl: INBOX_TTL });
  return id;
}

async function listInbox(env: Env, uk: string): Promise<InboxItem[]> {
  const out: InboxItem[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.AIDEN_OAUTH.list({ prefix: `wb:in:${uk}:`, cursor });
    for (const k of page.keys) {
      const v = await env.AIDEN_OAUTH.get(k.name);
      if (v) out.push(JSON.parse(v) as InboxItem);
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** REST for the app: GET /wb/inbox, POST /wb/inbox/ack {ids}, PUT /wb/outbox {snapshot}. */
export async function handleBaristaHttp(request: Request, env: Env, pathname: string): Promise<Response> {
  const auth = request.headers.get("Authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const uk = token ? await verifiedUser(env, token) : null;
  if (!uk) return Response.json({ error: "Sign in to Fellow in the app first." }, { status: 401 });

  if (request.method === "GET" && pathname === "/wb/inbox") {
    return Response.json({ items: await listInbox(env, uk) });
  }
  if (request.method === "POST" && pathname === "/wb/inbox/ack") {
    const body = (await request.json().catch(() => ({}))) as { ids?: string[] };
    await Promise.all((body.ids ?? []).slice(0, 200).map((id) => env.AIDEN_OAUTH.delete(`wb:in:${uk}:${id}`)));
    return Response.json({ ok: true });
  }
  if (request.method === "PUT" && pathname === "/wb/outbox") {
    const text = await request.text();
    if (text.length > 400_000) return Response.json({ error: "Snapshot too large" }, { status: 413 });
    JSON.parse(text); // must be JSON
    await env.AIDEN_OAUTH.put(`wb:out:${uk}`, text, { expirationTtl: OUTBOX_TTL });
    return Response.json({ ok: true });
  }
  return new Response("Not Found", { status: 404 });
}

const NOT_LINKED =
  "Couldn't tell which Fellow account this is. Reconnect the Fellow connector in Claude, then try again.";

export function registerBaristaTools(server: McpServer, getClient: () => Promise<FellowClient>, env: Env): void {
  const who = async (): Promise<string | null> => {
    const c = await getClient();
    const t = c.getToken();
    return t ? userKey(t) : null;
  };
  const text = (s: string) => ({ content: [{ type: "text" as const, text: s }] });

  server.tool(
    "log_cup",
    "Log a cup of coffee in Raven's Weekend Barista iPhone app (espresso on the Fellow Espresso Series 1, or drip on the Fellow Aiden). Use when Raven describes a coffee they just made, by voice or text. Only machine is required: fill in what they said and leave the rest out. The app files it under the right coffee by name and shows it in History the next time it opens or refreshes. Call coffee_log first if you need the exact coffee names or last settings.",
    {
      machine: z.enum(["espresso", "drip"]).describe("espresso = Espresso Series 1, drip = Aiden"),
      coffee: z.string().optional().describe("Coffee name as Raven calls it, e.g. 'Valle Inca'"),
      grind: z.string().optional().describe("Grinder setting, e.g. '2.1'"),
      dose_g: z.number().optional().describe("Grams of coffee in"),
      yield_g: z.number().optional().describe("Espresso only: grams in the cup"),
      seconds: z.number().optional().describe("Espresso only: shot time in seconds"),
      taste: z.enum(["sour", "a bit sour", "just right", "a bit bitter", "bitter"]).optional(),
      rating: z.number().int().min(1).max(5).optional(),
      notes: z.string().optional().describe("Raven's own words about the cup"),
      feedback: z.string().optional().describe("Your advice for next time, in plain words (shown on the cup)"),
      when: z.string().optional().describe("ISO 8601 time if not now"),
    },
    async (args) => {
      const uk = await who();
      if (!uk) return text(NOT_LINKED);
      await pushInbox(env, uk, "cup", args);
      return text(
        `Logged ${args.machine === "espresso" ? "an espresso" : "a drip coffee"}${args.coffee ? ` of ${args.coffee}` : ""}. ` +
          "It lands in Weekend Barista the next time the app opens or refreshes.",
      );
    },
  );

  server.tool(
    "add_feedback",
    "Save your advice on a cup in Weekend Barista, shown on that cup in the app. By default it goes on Raven's most recent cup; pass cup_id from coffee_log, or a coffee name, to aim it.",
    {
      feedback: z.string().describe("Plain, encouraging advice: what to change next time and why"),
      cup_id: z.string().optional(),
      coffee: z.string().optional().describe("Put it on the latest cup of this coffee"),
    },
    async (args) => {
      const uk = await who();
      if (!uk) return text(NOT_LINKED);
      await pushInbox(env, uk, "feedback", args);
      return text("Saved. It shows on the cup in Weekend Barista the next time the app opens.");
    },
  );

  server.tool(
    "add_dial_note",
    "Save a dialing-in note in Weekend Barista's 'Dialing in' tab: a grinder setting that works for a drink, roast or coffee; a habit for the machine; or a tip or learning (for example from a video Raven watched).",
    {
      kind: z.enum(["grinder", "machine", "tip"]),
      title: z.string().describe("Short, e.g. 'Light roast espresso'"),
      body: z.string().optional().describe("The note itself, in plain words"),
      machine: z.enum(["espresso", "drip", "both"]).optional(),
      grinder: z.string().optional(),
      grind_setting: z.string().optional(),
      applies_to: z.string().optional().describe("Drink, roast level or coffee name it works for"),
      pinned: z.boolean().optional(),
    },
    async (args) => {
      const uk = await who();
      if (!uk) return text(NOT_LINKED);
      await pushInbox(env, uk, "note", args);
      return text(`Saved "${args.title}" to Dialing in. It shows up the next time the app opens.`);
    },
  );

  server.tool(
    "coffee_log",
    "Read Raven's Weekend Barista log: recent cups (with ids, settings and how they tasted), coffees with roaster details, grinder settings and dialing-in notes. Use it before giving dial-in advice, or to find a cup_id for add_feedback. The app refreshes this each time it opens.",
    { limit: z.number().int().min(1).max(100).optional().describe("Most recent cups to show (default 20)") },
    async ({ limit }) => {
      const uk = await who();
      if (!uk) return text(NOT_LINKED);
      const raw = await env.AIDEN_OAUTH.get(`wb:out:${uk}`);
      if (!raw) return text("Nothing yet. Open Weekend Barista once while signed in to Fellow, and its log shows up here.");
      const snap = JSON.parse(raw) as { cups?: unknown[] } & Record<string, unknown>;
      if (Array.isArray(snap.cups)) snap.cups = snap.cups.slice(0, limit ?? 20);
      const pending = await listInbox(env, uk);
      return text(
        JSON.stringify(snap, null, 1) +
          (pending.length ? `\n\n${pending.length} item(s) sent from Claude are waiting for the app to open.` : ""),
      );
    },
  );
}
