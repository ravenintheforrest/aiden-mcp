/**
 * aiden-mcp — Cloudflare Worker hosting an MCP server for the Fellow Aiden coffee brewer.
 *
 * Unofficial — not affiliated with or endorsed by Fellow Industries.
 * Uses the same private API the Fellow iOS app uses; could break without notice.
 *
 * Architecture:
 *   - Streamable HTTP MCP transport at /mcp
 *   - OAuth 2.0 (auth code + PKCE, RFC 6749 + 7636) at /oauth/*
 *   - Discovery metadata at /.well-known/* (RFC 9728 + 8414)
 *   - Per-user Fellow auth: user signs in once, JWT cached for 1 hour
 *   - Stateless beyond short-lived KV records (codes ≤10min, tokens ≤1h)
 */

import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

import { clientFromHeaders, NoCredentialsError, ExpiredTokenError } from "./auth.js";
import { profileInputSchema, checkPulseConsistency, boolish } from "./validation.js";
import { FellowApiError, FellowClient, categorize, CUSTOM_PROFILE_CAP } from "./fellow-api.js";
import { diffProfileEcho } from "./fellow-schemas.js";
import { fetchCoffeeDetails } from "./coffee-fetcher.js";
import { brewingGuidelines } from "./brewing-guidelines.js";
import { flashBrewPlan } from "./flash-brew.js";
import { SUPPORTED_GRINDERS } from "./grinders.js";
import { runCanary } from "./canary.js";
import { registerBaristaTools, handleBaristaHttp } from "./barista.js";
import {
  espressoFieldsSchema,
  buildEspressoPayload,
  checkEspressoPayload,
  diffEspressoEcho,
  describeEspresso,
  espressoOrigin,
  fieldsFromWire,
} from "./espresso-validation.js";
import { espressoGuidelines } from "./espresso-guidelines.js";
import {
  protectedResourceMetadata,
  authorizationServerMetadata,
} from "./oauth/discovery.js";
import { handleRegister } from "./oauth/register.js";
import { handleAuthorizeGet, handleAuthorizePost } from "./oauth/authorize.js";
import { handleToken } from "./oauth/token.js";
import { Env } from "./oauth/kv.js";

const VERSION = "0.9.0";

/**
 * @param seed  Client already built by the /mcp pre-flight auth check. Reusing
 *              it means one Fellow /auth/login (or one KV read) per request
 *              instead of two, and lets the device-id cache inside the client
 *              survive across the calls a single tool makes.
 */
function makeServer(headers: Headers, env: Env, seed: FellowClient | null = null): McpServer {
  const server = new McpServer({
    name: "aiden-mcp",
    version: VERSION,
  });

  // One authenticated client per request, created on first use. Tools must
  // call this rather than clientFromHeaders directly.
  let clientPromise: Promise<FellowClient> | null = seed ? Promise.resolve(seed) : null;
  const getClient = (): Promise<FellowClient> =>
    (clientPromise ??= clientFromHeaders(headers, env));

  // ============================================================
  // list_profiles
  // ============================================================
  server.tool(
    "list_profiles",
    "List all brew profiles currently on your Fellow Aiden, grouped by category (custom, stock, shared). The 14-profile cap applies only to user-created custom profiles.",
    {},
    async () => {
      const client = await getClient();
      const device = await client.getDevice();
      const profiles = await client.listProfiles();

      const grouped = { custom: [], stock: [], shared: [], unknown: [] } as Record<
        ReturnType<typeof categorize>,
        typeof profiles
      >;
      for (const p of profiles) grouped[categorize(p)].push(p);

      // Stock and shared profiles can have null/missing fields, so be defensive.
      const fmt = (p: (typeof profiles)[number]) => {
        const id = p.id ?? "(no id)";
        const title = p.title ?? "(untitled)";
        const ratioPart = p.ratio != null ? `1:${p.ratio} ratio` : "";
        const bloomPart = p.bloomTemperature != null ? `${p.bloomTemperature}°C bloom` : "";
        const ss = Array.isArray(p.ssPulseTemperatures) ? p.ssPulseTemperatures : [];
        const ssPart = ss.length ? `SS ${ss.join("/")}°C` : "";
        const details = [ratioPart, bloomPart, ssPart].filter(Boolean).join(", ");
        return details ? `  ${id}  ${title}  —  ${details}` : `  ${id}  ${title}`;
      };

      const lines: string[] = [
        `Aiden: ${device.displayName ?? "Aiden"}`,
        `Custom slots: ${grouped.custom.length}/${CUSTOM_PROFILE_CAP} used`,
        "",
        `Custom profiles (${grouped.custom.length}):`,
        ...grouped.custom.map(fmt),
      ];
      if (grouped.stock.length) {
        lines.push("", `Stock profiles (${grouped.stock.length}, can't delete):`, ...grouped.stock.map(fmt));
      }
      if (grouped.shared.length) {
        lines.push("", `Shared/community profiles (${grouped.shared.length}):`, ...grouped.shared.map(fmt));
      }

      return {
        content: [{ type: "text", text: lines.join("\n") }],
      };
    },
  );

  // ============================================================
  // create_profile
  // ============================================================
  server.tool(
    "create_profile",
    "Create a new brew profile on your Aiden and return a brew.link URL. The profile will appear in the Fellow iOS app immediately. If the device is at its 14-profile cap, you'll get an error — call delete_profile first to free a slot.",
    profileInputSchema.shape,
    async (input) => {
      const parsed = profileInputSchema.parse(input);
      const consistencyErrors = checkPulseConsistency(parsed);
      if (consistencyErrors.length) {
        return {
          isError: true,
          content: [
            { type: "text", text: `Profile validation failed:\n  ${consistencyErrors.join("\n  ")}` },
          ],
        };
      }

      const client = await getClient();
      let created;
      try {
        created = await client.createProfile(parsed);
      } catch (err) {
        // The 14-slot cap is the single most common create failure. A bare
        // "you're full" costs the caller a whole design cycle to recover
        // from, so name the profiles worth deleting instead — least recently
        // used first, which is the choice the user would make anyway.
        if (err instanceof FellowApiError && /maximum number of profiles|14-profile cap/i.test(err.message)) {
          const candidates = (await client.listProfiles())
            .filter((p) => categorize(p) === "custom")
            .map((p) => p as typeof p & { lastUsedTime?: number | null })
            .sort((a, b) => (a.lastUsedTime ?? 0) - (b.lastUsedTime ?? 0))
            .slice(0, 5)
            .map((p) => {
              const used = p.lastUsedTime
                ? `last brewed ${new Date(p.lastUsedTime * 1000).toISOString().slice(0, 10)}`
                : "never brewed";
              return `  ${p.id}  ${p.title}  (${used})`;
            });
          return {
            isError: true,
            content: [
              {
                type: "text",
                text:
                  `Aiden is at its ${CUSTOM_PROFILE_CAP}-profile cap, so "${parsed.title}" was not created.\n` +
                  `Free a slot with delete_profile, then retry this exact create_profile call.\n\n` +
                  `Least-recently-used custom profiles (safest to delete first):\n` +
                  candidates.join("\n") +
                  `\n\nAsk the user which to delete — do not delete one on your own.`,
              },
            ],
          };
        }
        throw err;
      }

      // Verify Fellow saved what we sent. The API is undocumented — if a
      // field gets renamed/dropped server-side, the create still returns an
      // id and would otherwise look like a success while brewing with wrong
      // parameters. Surface any mismatch loudly.
      const drift = diffProfileEcho(parsed, created as unknown as Record<string, unknown>);

      const link = await client.shareProfile(created.id!);

      let text =
        `Created profile "${created.title}" (id: ${created.id}).\n` +
        `The profile is now on your Aiden — walk over and brew it directly, no extra step needed.\n\n` +
        `brew.link (optional, for sharing or QR-scanning at the device): ${link}`;
      if (drift.length) {
        text +=
          `\n\n⚠ IMPORTANT — Fellow saved different values than were sent (possible API change). ` +
          `Tell the user to verify the profile in the Fellow app before brewing:\n` +
          drift.map((d) => `  - ${d}`).join("\n");
      }

      return {
        content: [{ type: "text", text }],
      };
    },
  );

  // ============================================================
  // update_profile — dial in an existing recipe in place
  // ============================================================
  server.tool(
    "update_profile",
    "Update an existing brew profile on your Aiden in place. Pass the profile id (or exact title) plus ANY subset of the profile fields you want to change — unspecified fields keep their current values. Useful for dialing in an existing recipe (e.g. nudge ratio, drop a temperature) without delete-and-recreate. The brew.link URL stays the same since the profile id doesn't change.",
    {
      idOrTitle: z
        .string()
        .min(1)
        .describe("Profile id (e.g. 'p1') or exact case-sensitive title (e.g. 'Mpemba v3')"),
      title: z.string().min(1).max(50).optional().describe("New title (optional)"),
      ratio: z.coerce.number().min(8).max(20).optional(),
      bloomEnabled: boolish.optional(),
      bloomRatio: z.coerce.number().min(1).max(3).optional(),
      bloomDuration: z.coerce.number().int().min(1).max(120).optional(),
      bloomTemperature: z.coerce.number().min(50).max(99).optional(),
      ssPulsesEnabled: boolish.optional(),
      ssPulsesNumber: z.coerce.number().int().min(1).max(10).optional(),
      ssPulsesInterval: z.coerce.number().int().min(5).max(60).optional(),
      ssPulseTemperatures: z
        .preprocess((v) => (typeof v === "string" ? JSON.parse(v) : v), z.array(z.coerce.number().min(50).max(99)))
        .optional(),
      batchPulsesEnabled: boolish.optional(),
      batchPulsesNumber: z.coerce.number().int().min(1).max(10).optional(),
      batchPulsesInterval: z.coerce.number().int().min(5).max(60).optional(),
      batchPulseTemperatures: z
        .preprocess((v) => (typeof v === "string" ? JSON.parse(v) : v), z.array(z.coerce.number().min(50).max(99)))
        .optional(),
    },
    async (input) => {
      const { idOrTitle, ...changes } = input;
      const client = await getClient();
      const existing = await client.findProfile(idOrTitle);
      if (!existing) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `No profile matched "${idOrTitle}". Run list_profiles first — note that titles are case-sensitive.`,
            },
          ],
        };
      }
      // Merge changes with the existing profile so unspecified fields keep their values
      const merged = { ...existing, ...changes };
      // Drop the id from the body — it's in the URL path
      const { id, ...body } = merged;

      // Sanity: keep pulse counts and temperature arrays consistent
      const consistencyErrors = checkPulseConsistency({
        ...body,
        // zod parsed the optional fields, so set defaults the validator expects
        bloomEnabled: body.bloomEnabled ?? true,
        ssPulsesEnabled: body.ssPulsesEnabled ?? true,
        batchPulsesEnabled: body.batchPulsesEnabled ?? true,
        profileType: body.profileType ?? 0,
      } as never);
      if (consistencyErrors.length) {
        return {
          isError: true,
          content: [
            { type: "text", text: `Update would create inconsistent profile:\n  ${consistencyErrors.join("\n  ")}` },
          ],
        };
      }

      const updated = await client.updateProfile(
        existing.id!,
        body as Omit<typeof existing, "id">,
      );
      // Same echo verification as create_profile — catch the API silently
      // ignoring fields rather than reporting a clean update.
      const drift = diffProfileEcho(
        body as Record<string, unknown>,
        updated as unknown as Record<string, unknown>,
      );
      const changedFields = Object.keys(changes);
      let text =
        `Updated "${updated.title}" (id: ${existing.id}).\n` +
        `Changed: ${changedFields.length ? changedFields.join(", ") : "(no field changes — title only)"}\n` +
        `Profile id unchanged, so existing brew.link still works.`;
      if (drift.length) {
        text +=
          `\n\n⚠ IMPORTANT — Fellow saved different values than were sent (possible API change). ` +
          `Tell the user to verify the profile in the Fellow app before brewing:\n` +
          drift.map((d) => `  - ${d}`).join("\n");
      }
      return {
        content: [{ type: "text", text }],
      };
    },
  );

  // ============================================================
  // delete_profile
  // ============================================================
  server.tool(
    "delete_profile",
    "Delete a brew profile from your Aiden. Pass either the profile id (e.g. 'p10') or the exact title (e.g. 'Mpemba v2'). Use list_profiles first if you don't know the id.",
    {
      idOrTitle: z
        .string()
        .min(1)
        .describe("Either the profile id (e.g. 'p10') or the exact case-sensitive title"),
    },
    async ({ idOrTitle }) => {
      const client = await getClient();
      const profile = await client.findProfile(idOrTitle);
      if (!profile) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `No profile matched "${idOrTitle}". Run list_profiles to see what's available — note that titles are case-sensitive.`,
            },
          ],
        };
      }
      await client.deleteProfile(profile.id!);
      return {
        content: [{ type: "text", text: `Deleted profile "${profile.title}" (id: ${profile.id}).` }],
      };
    },
  );

  // ============================================================
  // share_profile
  // ============================================================
  server.tool(
    "share_profile",
    "Generate a brew.link URL for an existing profile on your Aiden. Use this to re-share a profile you already have. (create_profile already returns a brew.link, so you only need this for profiles created via the Fellow app or another tool.)",
    {
      idOrTitle: z
        .string()
        .min(1)
        .describe("Profile id (e.g. 'p10') or exact case-sensitive title"),
    },
    async ({ idOrTitle }) => {
      const client = await getClient();
      const profile = await client.findProfile(idOrTitle);
      if (!profile) {
        return {
          isError: true,
          content: [
            { type: "text", text: `No profile matched "${idOrTitle}". Run list_profiles first.` },
          ],
        };
      }
      const link = await client.shareProfile(profile.id!);
      return {
        content: [{ type: "text", text: `brew.link for "${profile.title}": ${link}` }],
      };
    },
  );

  // ============================================================
  // fetch_coffee_details — scrape a roaster product page
  // ============================================================
  server.tool(
    "fetch_coffee_details",
    "Fetch a coffee from a roaster's product page (Counter Culture, Onyx, Sey, Heart, etc. — any Shopify-based roaster) and return structured details: name, varieties, process, elevation, country, tasting notes, story. Use this when the user pastes a URL and wants you to design a brew profile from it.",
    {
      url: z
        .string()
        .url()
        .describe("Roaster product page URL, e.g. https://counterculturecoffee.com/products/mpemba"),
    },
    async ({ url }) => {
      const details = await fetchCoffeeDetails(url);

      // Format as readable text — easier for the LLM to reason over than raw JSON
      const lines: string[] = [
        details.coffee_name ? `Coffee: ${details.coffee_name}` : "Coffee: (name not found)",
        details.roaster ? `Roaster: ${details.roaster}` : "",
        details.country ? `Country: ${details.country}` : "",
        details.region ? `Region: ${details.region}` : "",
        details.producer ? `Producer: ${details.producer}` : "",
        details.elevation ? `Elevation: ${details.elevation}` : "",
        details.varieties?.length ? `Varieties: ${details.varieties.join(", ")}` : "",
        details.process ? `Process: ${details.process}` : "",
        details.tasting_notes?.length ? `Tasting notes: ${details.tasting_notes.join(", ")}` : "",
        "",
      ];
      if (details.description) {
        lines.push(`Description:\n${details.description.slice(0, 600)}${details.description.length > 600 ? "…" : ""}`);
      }
      if (details.story) {
        lines.push("", `Story:\n${details.story.slice(0, 800)}${details.story.length > 800 ? "…" : ""}`);
      }
      if (details.warnings.length) {
        lines.push("", `⚠ Warnings:`, ...details.warnings.map((w) => `  - ${w}`));
      }
      lines.push("", `Source: ${details.source} | URL: ${details.url}`);

      return {
        content: [{ type: "text", text: lines.filter((l) => l !== "").join("\n") || "(no details extracted)" }],
      };
    },
  );

  // ============================================================
  // brewing_guidelines — encoded heuristics for designing profiles
  // ============================================================
  server.tool(
    "brewing_guidelines",
    "Get Aiden-specific brewing guidelines tailored to a coffee's characteristics. Returns brewing principles + a starting-point recipe. Use this AFTER fetching coffee details (or when user provides them directly), then design the actual create_profile call using the returned principles. Note: if the user already has a profile made for this exact coffee (Fellow Drops or a roaster-shared profile), prefer adjusting that profile over redesigning it from these principles, since it was dialed in by people who tasted this coffee. Change one variable at a time (1–2°C max) toward what the user disliked.",
    {
      process: z.string().optional().describe("Process: washed, natural, honey, anaerobic, etc."),
      roast: z
        .string()
        .optional()
        .describe(
          "Roast level from the bag: light, medium-light, medium, medium-dark, dark. The strongest temperature driver in expert profiles — ASK the user if not stated.",
        ),
      varieties: z.array(z.string()).optional().describe("Varietal names, e.g. ['Bourbon', 'SL28']"),
      elevation: z.string().optional().describe("Elevation, e.g. '1,800–2,000 masl' or '1750m'"),
      tasting_notes: z.array(z.string()).optional().describe("Notes on the bag, e.g. ['fig', 'strawberry', 'honey']"),
      flavor_goal: z
        .string()
        .optional()
        .describe(
          "What the user is trying to achieve, e.g. 'more fruit', 'less acidity', 'bolder body'. Drives explicit recipe adjustments.",
        ),
      user_preference_ratio: z
        .number()
        .optional()
        .describe("User's typical ratio (e.g. 15 for 1:15). Defaults to 1:15 washed, 1:16 natural."),
      grinder: z
        .string()
        .optional()
        .describe(
          `User's grinder, so the grind setting comes back on their dial instead of the Baratza Encore reference scale. Supported: ${SUPPORTED_GRINDERS.join(", ")}. ASK the user what grinder they have if they haven't said.`,
        ),
      brew_basket: z
        .string()
        .optional()
        .describe(
          "Only for modded brew chambers: 'v60', 'orea', or 'kalita' if the user has swapped the stock flat-bottom basket for a dripper via an adapter. Omit for a stock Aiden. Adjusts grind and pulse pacing for the different drawdown geometry.",
        ),
    },
    async (input) => {
      const guidelines = brewingGuidelines(input);
      const lines = [
        guidelines.summary,
        "",
        "Principles:",
        ...guidelines.principles.map((p, i) => `  ${i + 1}. ${p}`),
        "",
        "Starting-point recipe (adjust based on principles above):",
        `  Ratio:   ${guidelines.starting_recipe.ratio}`,
        `  Bloom:   ${guidelines.starting_recipe.bloom}`,
        `  SS:      ${guidelines.starting_recipe.ss_pulses}`,
        `  Batch:   ${guidelines.starting_recipe.batch_pulses}`,
        `  Grind:   ${guidelines.starting_recipe.grind_setting}`,
      ];
      if (guidelines.warnings.length) {
        lines.push("", "Warnings:", ...guidelines.warnings.map((w) => `  ⚠ ${w}`));
      }
      return {
        content: [{ type: "text", text: lines.join("\n") }],
      };
    },
  );

  // ============================================================
  // flash_brew — Japanese iced coffee calculator
  // ============================================================
  server.tool(
    "flash_brew",
    "Plan a flash brew (Japanese iced coffee) on the Aiden: a hot, concentrated brew directly onto ice in the carafe. The default plan is honest: it sets the profile ratio to the true 1:9-1:12 hot-concentrate ratio (Fellow's API accepts ratios below the app's 1:14 minimum), so the machine's displayed dose and bloom sizing are simply correct. Returns the ice/water split, profile ratio to set, dose, grind adjustment, and technique steps. Pass machine_profile_ratio ONLY to brew with an existing 1:14+ profile unchanged — that returns the classic dose-misreport workaround instead. Pure math, no Aiden auth. Use brewing_guidelines first for the coffee's profile temps.",
    {
      dose_g: z.coerce.number().min(10).max(120).optional().describe("Coffee the user wants to use, in grams. Provide this OR target_volume_ml."),
      target_volume_ml: z.coerce.number().min(150).max(2000).optional().describe("Final drink size in ml (ice melt included). Used to derive the dose if dose_g not given."),
      total_ratio: z.coerce.number().min(10).max(20).optional().describe("True ratio including ice melt. Default 15 (Counter Culture uses 17, Lance Hedrick 12 — lower = stronger)."),
      ice_fraction: z.coerce.number().min(0.1).max(0.5).optional().describe("Share of total liquid that is ice in the carafe. Default 0.3; published recipes use 0.25-0.33."),
      machine_profile_ratio: z.coerce.number().min(8).max(20).optional().describe("Only set this to brew with an existing profile whose ratio stays as-is — the plan becomes the dose-misreport workaround for that ratio. Omit it (default) for the honest plan, where the profile ratio is set to the true hot-concentrate ratio."),
      grinder: z.string().optional().describe("User's grinder, to convert the flash-brew grind setting to their dial."),
    },
    async (input) => {
      const plan = flashBrewPlan(input);
      const lines = [...plan.lines];
      if (plan.warnings.length) {
        lines.push("", "Warnings:", ...plan.warnings.map((w) => `  ⚠ ${w}`));
      }
      return { content: [{ type: "text", text: lines.join("\n") }] };
    },
  );

  // ============================================================
  // list_schedules
  // ============================================================
  server.tool(
    "list_schedules",
    "List all scheduled brews on your Aiden. Each schedule has a recurrence pattern (which days of the week), a time of day, a profile to brew, and a water amount. Schedules can be enabled/disabled individually.",
    {
      include_raw: boolish
        .default(false)
        .describe(
          "Include the raw schedule JSON from Fellow. Off by default because it is very large (it embeds a full copy of each schedule's profile). Turn on only when diagnosing non-standard fields.",
        ),
    },
    async ({ include_raw }) => {
      const client = await getClient();
      const schedules = (await client.listSchedules()) as unknown as Array<Record<string, unknown>>;
      if (!schedules.length) {
        return { content: [{ type: "text", text: "No scheduled brews on this Aiden." }] };
      }
      const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
      const fmt = (s: Record<string, unknown>) => {
        const days = (s.days as boolean[] | undefined)
          ?.map((on, i) => (on ? dayNames[i] : null))
          .filter(Boolean)
          .join(",");
        const sec = (s.secondFromStartOfTheDay as number | undefined) ?? 0;
        const hh = Math.floor(sec / 3600);
        const mm = Math.floor((sec % 3600) / 60);
        const time = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
        const status = s.enabled ? "enabled" : "disabled";
        // A schedule with no days set can never fire — call that out rather
        // than printing a blank column the model has to interpret.
        const when = days || "NEVER FIRES (no days set)";
        return `  ${s.id ?? "(no id)"}  ${when}  ${time}  ${s.amountOfWater}mL  profile:${s.profileId}  [${status}]`;
      };

      const lines = [
        `Schedules (${schedules.length}, device local time):`,
        ...schedules.map(fmt),
      ];

      const inert = schedules.filter((s) => !(s.days as boolean[] | undefined)?.some(Boolean));
      if (inert.length) {
        lines.push(
          "",
          `Note: ${inert.length} schedule(s) have no days set and can never fire. ` +
            `They occupy the list but do nothing — delete_schedule will clear them.`,
        );
      }

      if (include_raw) {
        // Fellow embeds a full copy of the profile in every schedule, which
        // dwarfs the useful fields and repeats for schedules sharing a
        // profile. Drop it — profile details belong to list_profiles.
        const trimmed = schedules.map(({ profile, ...rest }) => rest);
        lines.push(
          "",
          "Raw JSON (nested `profile` copies stripped — see list_profiles for those):",
          JSON.stringify(trimmed, null, 2),
        );
      }

      return { content: [{ type: "text", text: lines.join("\n") }] };
    },
  );

  // ============================================================
  // create_schedule
  // ============================================================
  server.tool(
    "create_schedule",
    "Create a scheduled brew on your Aiden. The Aiden hardware fires the brew at the specified time on the specified days. Time is in DEVICE LOCAL TIME (the timezone configured on the brewer). The schedule is RECURRING — for a one-time 'today at 2pm' brew, set days[] with only today's day enabled, and either delete the schedule after it fires or use toggle_schedule to disable it. Days array indexes: [Sunday, Monday, Tuesday, Wednesday, Thursday, Friday, Saturday]. Find the profileId by calling list_profiles first.",
    {
      profileId: z
        .string()
        .regex(/^(p|plocal)\d+$/, "profileId must look like 'p7' or 'plocal2'")
        .describe("Profile id from list_profiles, e.g. 'p1' for Mpemba v3 or 'plocal0' for Light Roast"),
      time: z
        .string()
        .regex(/^([01]?\d|2[0-3]):[0-5]\d$/, "time must be 24-hour HH:MM, e.g. '07:30' or '14:00'")
        .describe("Local time of day in 24-hour HH:MM format, e.g. '07:00' for 7am, '14:00' for 2pm"),
      days: z
        .array(boolish)
        .length(7, "days must have exactly 7 entries [Sun, Mon, Tue, Wed, Thu, Fri, Sat]")
        .refine((d) => d.some(Boolean), {
          message:
            "At least one day must be true — a schedule with no days enabled can never fire.",
        })
        .describe(
          "7 booleans for [Sun, Mon, Tue, Wed, Thu, Fri, Sat]. e.g. [false,true,true,true,true,true,false] = weekdays only.",
        ),
      amountOfWater: z
        .coerce.number()
        .int()
        .min(150, "minimum 150 mL")
        .max(1500, "maximum 1500 mL")
        .describe("Brew volume in milliliters, 150–1500. A standard cup is ~240mL, full carafe is ~1000mL."),
      enabled: boolish.default(true).describe("Whether the schedule starts active. Default: true."),
    },
    async ({ profileId, time, days, amountOfWater, enabled }) => {
      const [hh, mm] = time.split(":").map(Number);
      const secondFromStartOfTheDay = hh * 3600 + mm * 60;
      const client = await getClient();
      const created = await client.createSchedule({
        profileId,
        secondFromStartOfTheDay,
        days,
        amountOfWater,
        enabled,
      });
      const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
      const dayList = days.map((on, i) => (on ? dayNames[i] : null)).filter(Boolean).join(",") || "(no days)";
      const onlyOneDay = days.filter(Boolean).length === 1;
      const oneShotNote = onlyOneDay
        ? "\n\n⚠ One-shot caveat: This is a recurring weekly schedule with one day enabled. It will fire again next week on the same day. After it fires today, call delete_schedule or toggle_schedule(enabled=false) to prevent that — or remind the user to do so."
        : "";
      const tzNote =
        "\n\n⚠ Time zone: " + time + " is in the brewer's local time, set on the Aiden device itself. Verify the device clock matches the user's wall clock before relying on this for time-critical brews.";
      return {
        content: [
          {
            type: "text",
            text:
              `Scheduled brew created (id: ${created.id}).\n` +
              `Profile ${profileId} will brew ${amountOfWater}mL at ${time} on ${dayList} (device local time).\n` +
              `${enabled ? "Active" : "Disabled — call toggle_schedule to enable when ready"}.` +
              tzNote +
              oneShotNote,
          },
        ],
      };
    },
  );

  // ============================================================
  // delete_schedule
  // ============================================================
  server.tool(
    "delete_schedule",
    "Delete a scheduled brew by its id. Use list_schedules first to find the id.",
    {
      scheduleId: z.string().min(1).describe("Schedule id from list_schedules"),
    },
    async ({ scheduleId }) => {
      const client = await getClient();
      await client.deleteSchedule(scheduleId);
      return { content: [{ type: "text", text: `Deleted schedule ${scheduleId}.` }] };
    },
  );

  // ============================================================
  // toggle_schedule
  // ============================================================
  server.tool(
    "toggle_schedule",
    "Enable or disable an existing scheduled brew without deleting it. Useful for pausing a recurring schedule (e.g. weekday morning brew) during vacation.",
    {
      scheduleId: z.string().min(1).describe("Schedule id from list_schedules"),
      enabled: boolish.describe("true to activate the schedule, false to pause it"),
    },
    async ({ scheduleId, enabled }) => {
      const client = await getClient();
      await client.toggleSchedule(scheduleId, enabled);
      return {
        content: [
          { type: "text", text: `Schedule ${scheduleId} ${enabled ? "enabled" : "disabled"}.` },
        ],
      };
    },
  );

  // ============================================================
  // get_device_info
  // ============================================================
  server.tool(
    "get_device_info",
    "Get info about your connected Aiden brewer (name, profile count, slot usage). Lightweight call useful for verifying credentials work before doing heavier operations.",
    {},
    async () => {
      const client = await getClient();
      const device = await client.getDevice();
      const profiles = await client.listProfiles();
      const customCount = profiles.filter((p) => categorize(p) === "custom").length;
      return {
        content: [
          {
            type: "text",
            text:
              `Device: ${device.displayName ?? "Aiden"}\n` +
              `ID: ${device.id}\n` +
              `Custom profile slots: ${customCount}/${CUSTOM_PROFILE_CAP}\n` +
              `Total profiles visible (incl. stock + shared): ${profiles.length}`,
          },
        ],
      };
    },
  );

  // Weekend Barista: log cups, feedback and dialing-in notes for the iPhone app (src/barista.ts).
  registerBaristaTools(server, getClient, env);

  // ============================================================
  // Espresso Series 1 tools
  // ============================================================
  const espressoFail = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });

  server.tool(
    "get_espresso_device_info",
    "Check the Fellow Espresso Series 1 on this account: name, firmware, whether it's online, which profile is active, and how many custom profiles it holds. Note: Fellow's cloud has no live pressure/flow/shot data for the ES1; only profiles.",
    {},
    async () => {
      const client = await getClient();
      const d = await client.getEspressoDevice();
      const profiles = await client.listEspressoProfiles();
      const active = profiles.find((p) => p.id === d.activeProfileId);
      const custom = profiles.filter((p) => espressoOrigin(p) === "custom").length;
      return {
        content: [
          {
            type: "text",
            text:
              `Espresso machine: ${d.displayName ?? "Espresso Series 1"} (${d.id})\n` +
              `Online: ${d.isConnected === false ? "no" : d.isConnected ? "yes" : "unknown"}\n` +
              `Firmware: ${d.firmwareVersion ?? "unknown"}\n` +
              `Active profile: ${active ? `${active.title} (${active.id})` : (d.activeProfileId ?? "none")}\n` +
              `Profiles visible: ${profiles.length} (${custom} custom)`,
          },
        ],
      };
    },
  );

  server.tool(
    "list_espresso_profiles",
    "List the pressure profiles on the Espresso Series 1, grouped as custom (yours, editable), Fellow factory, and Fellow Drops. Each line shows dose/yield, temperature, pre-infusion and the pressure stages.",
    {
      include_raw: boolish.default(false).describe("Also return Fellow's raw JSON (large). Only for debugging."),
    },
    async ({ include_raw }) => {
      const client = await getClient();
      const d = await client.getEspressoDevice();
      const profiles = await client.listEspressoProfiles();
      const groups: Record<"custom" | "factory" | "drop", typeof profiles> = { custom: [], factory: [], drop: [] };
      for (const p of profiles) groups[espressoOrigin(p)].push(p);
      const fmt = (p: (typeof profiles)[number]) =>
        `  ${p.id}${p.id === d.activeProfileId ? " ★" : ""}  ${p.title ?? "(untitled)"}${p.roasterName ? ` (${p.roasterName})` : ""}  —  ${describeEspresso(p)}`;
      const lines = [
        `Custom (${groups.custom.length}):`,
        ...groups.custom.map(fmt),
        "",
        `Fellow factory (${groups.factory.length}, read-only):`,
        ...groups.factory.map(fmt),
        "",
        `Fellow Drops (${groups.drop.length}, read-only):`,
        ...groups.drop.map(fmt),
        "",
        "★ = active on the machine.",
      ];
      if (include_raw) lines.push("", "Raw:", JSON.stringify(profiles, null, 1));
      return { content: [{ type: "text", text: lines.join("\n") }] };
    },
  );

  server.tool(
    "create_espresso_profile",
    "Create a pressure profile on the Espresso Series 1 and return a brew.link. Give a title plus any fields; the rest default to Fellow's classic shot (18 g, 1:2, 93°C, 5 s pre-infusion at 3 bar, 25 s at 9 bar). Use espresso_guidelines first to design one from a coffee. Set make_active to put it on the machine's front panel.",
    {
      ...espressoFieldsSchema.shape,
      title: z.string().min(1).max(50).describe("Name shown on the machine (plain ASCII)."),
      make_active: boolish.default(false).describe("Also select it on the machine."),
    },
    async (input) => {
      const { make_active, ...fields } = input;
      const payload = buildEspressoPayload(espressoFieldsSchema.parse(fields));
      const problems = checkEspressoPayload(payload);
      if (problems.length) return espressoFail(`Profile not sent:\n  ${problems.join("\n  ")}`);
      const client = await getClient();
      const created = await client.createEspressoProfile(payload);
      if (!created?.id) return espressoFail(`Fellow did not return a profile id: ${JSON.stringify(created).slice(0, 300)}`);
      const drift = diffEspressoEcho(payload, created);
      let text = `Created "${created.title}" (id ${created.id}): ${describeEspresso({ ...payload, ...created })}.`;
      if (make_active) {
        await client.setActiveEspressoProfile(created.id);
        text += "\nIt's now the active profile on the machine.";
      }
      try {
        text += `\nbrew.link: ${await client.shareEspressoProfile(created.id)}`;
      } catch {
        /* link is optional */
      }
      if (drift.length) text += `\n\n⚠ Fellow saved different values than sent (check in the Fellow app):\n  ${drift.join("\n  ")}`;
      return { content: [{ type: "text", text }] };
    },
  );

  server.tool(
    "update_espresso_profile",
    "Change a custom Espresso Series 1 profile in place. Pass its id or exact title plus only the fields to change; everything else keeps its value. Factory and Drops profiles can't be edited (create a copy instead). To replace the stages, pass the full new stages list.",
    {
      profile: z.string().min(1).describe("Profile id or exact title."),
      ...espressoFieldsSchema.shape,
    },
    async (input) => {
      const { profile: ref, ...fields } = input;
      const client = await getClient();
      const current = await client.findEspressoProfile(ref);
      if (!current?.id) return espressoFail(`No espresso profile "${ref}". Call list_espresso_profiles.`);
      if (espressoOrigin(current) !== "custom") {
        return espressoFail(`"${current.title}" is a ${espressoOrigin(current)} profile and can't be edited. Create a custom copy with create_espresso_profile.`);
      }
      const payload = buildEspressoPayload(espressoFieldsSchema.parse(fields), fieldsFromWire(current));
      const problems = checkEspressoPayload(payload);
      if (problems.length) return espressoFail(`Profile not sent:\n  ${problems.join("\n  ")}`);
      const saved = await client.updateEspressoProfile(current.id, payload);
      const drift = diffEspressoEcho(payload, saved ?? {});
      let text = `Updated "${payload.title}" (id ${current.id}): ${describeEspresso({ ...payload, ...(saved ?? {}) })}.`;
      if (drift.length) text += `\n\n⚠ Fellow saved different values than sent:\n  ${drift.join("\n  ")}`;
      return { content: [{ type: "text", text }] };
    },
  );

  server.tool(
    "delete_espresso_profile",
    "Delete a custom Espresso Series 1 profile by id or exact title. Permanent: Fellow has no undo. Confirm with the user first.",
    { profile: z.string().min(1).describe("Profile id or exact title.") },
    async ({ profile: ref }) => {
      const client = await getClient();
      const current = await client.findEspressoProfile(ref);
      if (!current?.id) return espressoFail(`No espresso profile "${ref}".`);
      if (espressoOrigin(current) !== "custom") return espressoFail(`"${current.title}" is a ${espressoOrigin(current)} profile and can't be deleted.`);
      await client.deleteEspressoProfile(current.id);
      return { content: [{ type: "text", text: `Deleted "${current.title}" (${current.id}).` }] };
    },
  );

  server.tool(
    "set_active_espresso_profile",
    "Select which profile shows on the Espresso Series 1's front panel (any profile: custom, factory or Drops). Does not start a shot.",
    { profile: z.string().min(1).describe("Profile id or exact title.") },
    async ({ profile: ref }) => {
      const client = await getClient();
      const p = await client.findEspressoProfile(ref);
      if (!p?.id) return espressoFail(`No espresso profile "${ref}".`);
      await client.setActiveEspressoProfile(p.id);
      return { content: [{ type: "text", text: `"${p.title}" is now active on the machine.` }] };
    },
  );

  server.tool(
    "share_espresso_profile",
    "Make a brew.link for an Espresso Series 1 profile. The link is a permanent snapshot: it can't be revoked and doesn't follow later edits.",
    { profile: z.string().min(1).describe("Profile id or exact title.") },
    async ({ profile: ref }) => {
      const client = await getClient();
      const p = await client.findEspressoProfile(ref);
      if (!p?.id) return espressoFail(`No espresso profile "${ref}".`);
      const link = await client.shareEspressoProfile(p.id);
      return { content: [{ type: "text", text: `brew.link for "${p.title}": ${link}` }] };
    },
  );

  server.tool(
    "espresso_guidelines",
    "Design a starting Espresso Series 1 pressure profile from a coffee's characteristics (roast, process, elevation, tasting notes, goal). Returns the profile fields ready for create_espresso_profile, the reasoning, and dial-in steps. Use fetch_coffee_details first when the user has a roaster URL. If the user has an Aiden profile for the same coffee, pass its bloom temperature as aiden_temp_c. If a Fellow Drop exists for this coffee, start from that instead. No auth needed.",
    {
      roast: z.enum(["light", "medium-light", "medium", "medium-dark", "dark"]).optional(),
      process: z.string().optional().describe("e.g. washed, natural, honey, anaerobic."),
      elevation: z.string().optional().describe("e.g. '1800-2000m' or '6000 ft'."),
      tasting_notes: z.array(z.string()).optional(),
      is_blend: boolish.optional(),
      is_decaf: boolish.optional(),
      goal: z
        .enum(["balanced", "sweeter", "brighter", "more body", "less sour", "less bitter", "more clarity", "for milk"])
        .optional()
        .describe("What the user wants from this shot, or what to fix from the last one."),
      style: z.enum(["auto", "classic", "lever", "modern", "turbo"]).optional().describe("Force a profile shape. Default auto."),
      aiden_temp_c: z.coerce.number().min(80).max(100).optional().describe("Bloom temperature of the user's Aiden profile for this coffee."),
      dose_g: z.coerce.number().min(6).max(30).optional(),
    },
    async (input) => {
      const g = espressoGuidelines(input);
      const p = g.profile;
      const lines = [
        `Shape: ${g.style}`,
        "",
        "Why:",
        ...g.why.map((w) => `  - ${w}`),
        "",
        "Starting profile (pass to create_espresso_profile with a title):",
        `  ${describeEspresso(buildEspressoPayload({ ...p, title: "preview" }) as never)}`,
        "",
        JSON.stringify(p),
        "",
        "Dial-in:",
        ...g.dial_in.map((d) => `  - ${d}`),
      ];
      if (g.warnings.length) lines.push("", "Warnings:", ...g.warnings.map((w) => `  ⚠ ${w}`));
      return { content: [{ type: "text", text: lines.join("\n") }] };
    },
  );

  // ============================================================
  // Tool annotations (MCP 2025-03-26+). Hints for clients deciding when to
  // ask the user before running a tool. openWorldHint marks tools that talk
  // to an outside service (Fellow's API or a roaster's site).
  // ============================================================
  const ANNOTATIONS: Record<string, ToolAnnotations> = {
    list_profiles: { title: "List brew profiles", readOnlyHint: true, openWorldHint: true },
    get_device_info: { title: "Get Aiden device info", readOnlyHint: true, openWorldHint: true },
    list_schedules: { title: "List brew schedules", readOnlyHint: true, openWorldHint: true },
    fetch_coffee_details: { title: "Fetch coffee details", readOnlyHint: true, openWorldHint: true },
    brewing_guidelines: { title: "Brewing guidelines", readOnlyHint: true, openWorldHint: false },
    flash_brew: { title: "Plan a flash brew", readOnlyHint: true, openWorldHint: false },
    share_profile: { title: "Share a profile", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    create_profile: { title: "Create a profile", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    update_profile: { title: "Update a profile", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    delete_profile: { title: "Delete a profile", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    create_schedule: { title: "Create a schedule", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    delete_schedule: { title: "Delete a schedule", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    toggle_schedule: { title: "Turn a schedule on or off", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    get_espresso_device_info: { title: "Get espresso machine info", readOnlyHint: true, openWorldHint: true },
    list_espresso_profiles: { title: "List espresso profiles", readOnlyHint: true, openWorldHint: true },
    espresso_guidelines: { title: "Espresso guidelines", readOnlyHint: true, openWorldHint: false },
    create_espresso_profile: { title: "Create an espresso profile", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    update_espresso_profile: { title: "Update an espresso profile", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    delete_espresso_profile: { title: "Delete an espresso profile", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    set_active_espresso_profile: { title: "Select an espresso profile", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    log_cup: { title: "Log a cup (Weekend Barista)", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    add_feedback: { title: "Add cup feedback (Weekend Barista)", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    add_dial_note: { title: "Add a dialing-in note (Weekend Barista)", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    coffee_log: { title: "Read the coffee log (Weekend Barista)", readOnlyHint: true, openWorldHint: false },
    share_espresso_profile: { title: "Share an espresso profile", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  };
  const registered = (server as unknown as { _registeredTools: Record<string, RegisteredTool> })._registeredTools;
  for (const [name, annotations] of Object.entries(ANNOTATIONS)) {
    const tool = registered[name];
    if (!tool) throw new Error(`annotation for unknown tool ${name}`);
    tool.annotations = annotations;
  }

  return server;
}

// ============================================================
// Worker entry — route dispatch
// ============================================================
export default {
  /**
   * Cron-triggered API-drift canary (see src/canary.ts and wrangler.toml
   * [triggers]). No-ops unless CANARY_* secrets are configured.
   */
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runCanary(env));
  },

  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const origin = `${url.protocol}//${url.host}`;
    const pathname = url.pathname;

    try {
      // ---- Discovery (no auth) ----
      if (request.method === "GET" && pathname === "/.well-known/oauth-protected-resource") {
        return protectedResourceMetadata(origin);
      }
      if (request.method === "GET" && pathname === "/.well-known/oauth-authorization-server") {
        return authorizationServerMetadata(origin);
      }

      // ---- OAuth endpoints ----
      if (request.method === "POST" && pathname === "/oauth/register") {
        return handleRegister(request, env);
      }
      if (request.method === "GET" && pathname === "/oauth/authorize") {
        return handleAuthorizeGet(url, env);
      }
      if (request.method === "POST" && pathname === "/oauth/authorize") {
        return handleAuthorizePost(request, env);
      }
      if (request.method === "POST" && pathname === "/oauth/token") {
        return handleToken(request, env);
      }

      // ---- Health / root ----
      if (request.method === "GET" && (pathname === "/" || pathname === "/health")) {
        return Response.json({
          name: "aiden-mcp",
          version: VERSION,
          description:
            "MCP server for Fellow Aiden brewer. Unofficial — not affiliated with Fellow Industries.",
          transport: "streamable-http",
          mcp_endpoint: "/mcp",
          oauth: {
            metadata: `${origin}/.well-known/oauth-authorization-server`,
            authorize: `${origin}/oauth/authorize`,
            token: `${origin}/oauth/token`,
            register: `${origin}/oauth/register`,
          },
          docs: "https://github.com/ravenintheforrest/aiden-mcp",
        });
      }

      // ---- Weekend Barista app mailbox (src/barista.ts) ----
      if (pathname.startsWith("/wb/")) {
        return handleBaristaHttp(request, env, pathname);
      }

      // ---- MCP resource endpoint ----
      if (pathname === "/mcp" || pathname === "/sse") {
        // This transport is stateless (sessionIdGenerator: undefined) and answers
        // in plain JSON (enableJsonResponse: true), so it has no standalone SSE
        // stream to hand out. Handing it a GET makes handleRequest hang forever
        // instead of replying: the Workers runtime eventually kills the request,
        // the client reads that as a dropped stream and immediately reconnects,
        // and the retry loop runs ~2 req/s indefinitely. One stuck Node client
        // did that from 2026-08-16 19:00 onward and burned ~165k requests in a
        // day, blowing the 100k/day account limit.
        //
        // The MCP spec says a server that does not offer a stream here MUST
        // answer 405, which is what stops a conforming client from retrying.
        if (request.method !== "POST") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              error: {
                code: -32000,
                message: "Method Not Allowed: this endpoint accepts POST only (no SSE stream)",
              },
              id: null,
            }),
            {
              status: 405,
              headers: { "Content-Type": "application/json", Allow: "POST" },
            },
          );
        }

        // Every MCP request needs credentials, including initialize and
        // tools/list. An unauthenticated request gets 401 + WWW-Authenticate,
        // which is how MCP clients (Claude connectors) discover the OAuth
        // flow and start sign-in. Before 0.7.0 initialize, tools/list and the
        // three no-device tools were open to anyone.
        // Reused by makeServer so the request authenticates once, not twice.
        let seededClient: FellowClient | null = null;
        {
          try {
            seededClient = await clientFromHeaders(request.headers, env);
          } catch (err) {
            // Both "no credentials" and "expired/invalid token" return HTTP 401
            // with WWW-Authenticate. This is what makes Claude attempt its
            // refresh-token grant (and fall back to re-auth only if that fails).
            // Returning 200 here would suppress refresh entirely.
            if (
              err instanceof ExpiredTokenError ||
              err instanceof NoCredentialsError ||
              (err instanceof FellowApiError && err.status === 401)
            ) {
              const desc = err instanceof Error ? err.message : "unauthorized";
              return new Response(
                JSON.stringify({ error: "invalid_token", error_description: desc }),
                {
                  status: 401,
                  headers: {
                    "Content-Type": "application/json",
                    "WWW-Authenticate": `Bearer realm="aiden-mcp", error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
                  },
                },
              );
            }
            throw err;
          }
        }

        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        const server = makeServer(request.headers, env, seededClient);
        await server.connect(transport);
        return await transport.handleRequest(request);
      }

      return new Response("Not Found", { status: 404 });
    } catch (err) {
      if (err instanceof FellowApiError) {
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (err.status === 401) {
          // RFC 6750: tell the client where to authenticate
          headers["WWW-Authenticate"] = `Bearer realm="aiden-mcp", resource_metadata="${origin}/.well-known/oauth-protected-resource"`;
        }
        return new Response(JSON.stringify({ error: err.message, status: err.status }), {
          status: err.status ?? 500,
          headers,
        });
      }
      const message = err instanceof Error ? err.message : "Unknown error";
      return new Response(JSON.stringify({ error: message }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
  },
};
