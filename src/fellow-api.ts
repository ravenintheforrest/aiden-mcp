/**
 * Fellow Aiden API client.
 *
 * Talks to the same private API the official Fellow iOS app uses.
 * No public docs — endpoints discovered from the iOS app traffic.
 * Could change without notice.
 *
 * Auth model: each MCP request brings its own Fellow email/password
 * via headers, we exchange them for a JWT, use it for one batch of
 * calls, discard. Nothing is stored server-side.
 */

const API_ROOT = "https://l8qtmnc692.execute-api.us-west-2.amazonaws.com";
const BASE_URL = `${API_ROOT}/v1`;
/** Espresso Series 1 routes live under /v2/solo/ (ids prefixed FS_). */
const SOLO_URL = `${API_ROOT}/v2/solo`;
const USER_AGENT = "Fellow/5 CFNetwork/1568.300.101 Darwin/24.2.0";

export interface FellowProfile {
  id?: string;
  profileType: number;
  title: string;
  ratio: number;
  bloomEnabled: boolean;
  bloomRatio: number;
  bloomDuration: number;
  bloomTemperature: number;
  ssPulsesEnabled: boolean;
  ssPulsesNumber: number;
  ssPulsesInterval: number;
  ssPulseTemperatures: number[];
  batchPulsesEnabled: boolean;
  batchPulsesNumber: number;
  batchPulsesInterval: number;
  batchPulseTemperatures: number[];
}

export interface FellowDevice {
  id: string;
  displayName?: string;
}

/**
 * Profile categories (Fellow doesn't expose this; inferred from id prefix):
 *   - "custom":    p0…p13 — user-created profiles, capped at 14
 *   - "stock":     plocal* — built-in (Light/Medium/Dark/Cold Brew), can't delete
 *   - "shared":    d* — community/Brew Studio profiles others have shared
 */
export type ProfileCategory = "custom" | "stock" | "shared" | "unknown";

export function categorize(profile: FellowProfile): ProfileCategory {
  const id = profile.id ?? "";
  if (/^p\d+$/.test(id)) return "custom";
  if (id.startsWith("plocal")) return "stock";
  if (/^d\d+$/.test(id)) return "shared";
  return "unknown";
}

export const CUSTOM_PROFILE_CAP = 14;

/**
 * Fields Fellow manages server-side; they come back in profile reads and
 * must not be sent in writes. List mirrors 9b/fellow-aiden.
 */
export const SERVER_SIDE_PROFILE_FIELDS = [
  "id",
  "createdAt",
  "deletedAt",
  "lastUsedTime",
  "sharedFrom",
  "isDefaultProfile",
  "instantBrew",
  "folder",
  "duration",
  "lastGBQuantity",
  // Not in 9b/fellow-aiden's list; Fellow's PATCH validation rejects these
  // by name ("property deviceId should not exist", observed live 2026-06)
  "deviceId",
  "synced",
  "updatedAt",
];

export class FellowApiError extends Error {
  constructor(
    message: string,
    public status?: number,
    public body?: unknown,
  ) {
    super(message);
    this.name = "FellowApiError";
  }
}

export class FellowClient {
  private token: string | null = null;
  private deviceId: string | null = null;
  private deviceName: string | null = null;

  constructor(
    private email: string,
    private password: string,
  ) {}

  /**
   * Construct a client from an existing Fellow JWT (no email/password).
   * Used by the OAuth flow: we already authenticated during /oauth/authorize,
   * the JWT is in KV, we hand it back to a fresh client for resource requests.
   */
  static fromJwt(jwt: string): FellowClient {
    const c = new FellowClient("", "");
    c.token = jwt;
    return c;
  }

  getToken(): string | null {
    return this.token;
  }

  private headers(): HeadersInit {
    const h: HeadersInit = {
      "Content-Type": "application/json",
      "User-Agent": USER_AGENT,
    };
    if (this.token) h["Authorization"] = `Bearer ${this.token}`;
    return h;
  }

  refreshToken: string | null = null;

  async authenticate(): Promise<void> {
    if (this.token) return; // already authenticated (e.g. via fromJwt)
    const r = await fetch(`${BASE_URL}/auth/login`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ email: this.email, password: this.password }),
    });
    const body = (await r.json()) as {
      accessToken?: string;
      refreshToken?: string;
      message?: string;
      [key: string]: unknown;
    };
    if (!body.accessToken) {
      throw new FellowApiError(
        body.message || "Login failed (check Fellow email/password)",
        r.status,
        body,
      );
    }
    this.token = body.accessToken;
    if (typeof body.refreshToken === "string") this.refreshToken = body.refreshToken;
  }

  /**
   * Exchange a Fellow refresh token for a fresh access token via
   * POST /auth/refresh-token.
   *
   * Contract (discovered empirically): the (possibly expired) access JWT goes
   * in the Authorization header — Fellow validates its signature, not its
   * expiry — and the refresh token goes in the body. Returns the new access
   * JWT. Fellow does not rotate the refresh token, so we carry it forward.
   */
  static async refresh(
    accessJwt: string,
    refreshToken: string,
  ): Promise<{ accessToken: string; refreshToken: string }> {
    const r = await fetch(`${BASE_URL}/auth/refresh-token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": USER_AGENT,
        Authorization: `Bearer ${accessJwt}`,
      },
      body: JSON.stringify({ refreshToken }),
    });
    const body = (await r.json()) as {
      accessToken?: string;
      refreshToken?: string;
      message?: string;
    };
    if (!r.ok || !body.accessToken) {
      throw new FellowApiError(body.message || "Fellow refresh failed", r.status, body);
    }
    return {
      accessToken: body.accessToken,
      refreshToken: typeof body.refreshToken === "string" ? body.refreshToken : refreshToken,
    };
  }

  /**
   * Decode the JWT exp claim (seconds since epoch). Returns null if unparseable.
   */
  static jwtExpiry(jwt: string): number | null {
    try {
      const parts = jwt.split(".");
      if (parts.length < 2) return null;
      // base64url → base64
      const payload = parts[1].replaceAll("-", "+").replaceAll("_", "/");
      const padded = payload + "=".repeat((4 - (payload.length % 4)) % 4);
      const decoded = JSON.parse(atob(padded)) as { exp?: number };
      return typeof decoded.exp === "number" ? decoded.exp : null;
    } catch {
      return null;
    }
  }

  async getDevice(): Promise<FellowDevice> {
    if (this.deviceId) return { id: this.deviceId, displayName: this.deviceName ?? undefined };
    const r = await fetch(`${BASE_URL}/devices?dataType=real`, {
      headers: this.headers(),
    });
    const devices = (await r.json()) as FellowDevice[];
    // The device registry is shared across Fellow products. Once an
    // Espresso Series 1 (FS_ id) is on the account, devices[0] may be the
    // espresso machine, and every Aiden route 404s on it. Pick the brewer.
    const aidens = Array.isArray(devices)
      ? devices.filter((d) => !String(d.id ?? "").startsWith("FS_"))
      : [];
    if (!aidens.length) {
      throw new FellowApiError("No Aiden device found on this Fellow account", r.status);
    }
    const d = aidens.find((x) => String(x.id).startsWith("FB_")) ?? aidens[0];
    this.deviceId = d.id;
    this.deviceName = d.displayName ?? null;
    return d;
  }

  async listProfiles(): Promise<FellowProfile[]> {
    const { id } = await this.getDevice();
    const r = await fetch(`${BASE_URL}/devices/${id}/profiles`, {
      headers: this.headers(),
    });
    if (!r.ok) {
      throw new FellowApiError(`Failed to list profiles`, r.status, await r.text());
    }
    return (await r.json()) as FellowProfile[];
  }

  async createProfile(profile: Omit<FellowProfile, "id">): Promise<FellowProfile> {
    const { id } = await this.getDevice();
    const r = await fetch(`${BASE_URL}/devices/${id}/profiles`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(profile),
    });
    const body = (await r.json()) as FellowProfile & { message?: string; error?: string };
    if (!body.id) {
      // Common case: 14-profile cap
      if (typeof body.message === "string" && body.message.includes("maximum number of profiles")) {
        throw new FellowApiError(
          "Aiden has reached its 14-profile cap. Delete an old profile first using delete_profile.",
          r.status,
          body,
        );
      }
      throw new FellowApiError(body.message || "Failed to create profile", r.status, body);
    }
    return body;
  }

  async updateProfile(
    profileId: string,
    profile: Omit<FellowProfile, "id">,
  ): Promise<FellowProfile> {
    const { id } = await this.getDevice();
    // Fellow's gateway only routes PATCH here — PUT falls through to AWS
    // SigV4 parsing and dies on the Bearer token ("Invalid key=value pair").
    // Server-managed fields picked up from the list response must be
    // stripped or the PATCH is rejected (field list from 9b/fellow-aiden).
    const payload: Record<string, unknown> = { ...profile };
    for (const f of SERVER_SIDE_PROFILE_FIELDS) delete payload[f];
    const r = await fetch(`${BASE_URL}/devices/${id}/profiles/${profileId}`, {
      method: "PATCH",
      headers: this.headers(),
      body: JSON.stringify(payload),
    });
    const body = (await r.json()) as FellowProfile & { message?: string };
    if (!r.ok || (!body.id && body.id !== "")) {
      throw new FellowApiError(
        body.message || `Failed to update profile ${profileId}`,
        r.status,
        body,
      );
    }
    return body;
  }

  async deleteProfile(profileId: string): Promise<void> {
    const { id } = await this.getDevice();
    const r = await fetch(`${BASE_URL}/devices/${id}/profiles/${profileId}`, {
      method: "DELETE",
      headers: this.headers(),
    });
    if (!r.ok) {
      throw new FellowApiError(
        `Failed to delete profile ${profileId}`,
        r.status,
        await r.text(),
      );
    }
  }

  async shareProfile(profileId: string): Promise<string> {
    const { id } = await this.getDevice();
    const r = await fetch(`${BASE_URL}/devices/${id}/profiles/${profileId}/share`, {
      method: "POST",
      headers: this.headers(),
    });
    const body = (await r.json()) as { link?: string; message?: string };
    if (!body.link) {
      throw new FellowApiError(body.message || "Failed to generate brew.link", r.status, body);
    }
    return body.link;
  }

  /**
   * Find a profile by id OR title (case-sensitive). Returns null if not found.
   */
  async findProfile(idOrTitle: string): Promise<FellowProfile | null> {
    const profiles = await this.listProfiles();
    return profiles.find((p) => p.id === idOrTitle || p.title === idOrTitle) ?? null;
  }

  // ============================================================
  // Espresso Series 1 — /v2/solo/devices/{FS_id}/...
  // Route map and body rules from ehthayer/curvia FELLOW_API.md.
  // ============================================================

  private espressoDevice: EspressoDevice | null = null;

  private async soloJson<T>(path: string, init: RequestInit = {}, what = "request"): Promise<T> {
    const r = await fetch(`${SOLO_URL}${path}`, { ...init, headers: this.headers() });
    const text = await r.text();
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      /* keep text */
    }
    if (!r.ok) {
      const msg = (body as { message?: unknown } | null)?.message;
      const detail = Array.isArray(msg) ? msg.join("; ") : typeof msg === "string" ? msg : text.slice(0, 300);
      throw new FellowApiError(`Espresso ${what} failed (${r.status}): ${detail}`, r.status, body);
    }
    return body as T;
  }

  /** The Espresso Series 1 on this account (fresh read: carries activeProfileId). */
  async getEspressoDevice(): Promise<EspressoDevice> {
    if (!this.espressoDevice) {
      const list = await this.soloJson<EspressoDevice[] | { items?: EspressoDevice[] }>(
        "/devices",
        {},
        "device list",
      );
      const arr = Array.isArray(list) ? list : (list?.items ?? []);
      const d = arr.find((x) => String(x.id ?? "").startsWith("FS_")) ?? arr[0];
      if (!d?.id) {
        throw new FellowApiError(
          "No Espresso Series 1 found on this Fellow account. Set the machine up in the Fellow app first.",
          404,
        );
      }
      this.espressoDevice = d;
    }
    const id = encodeURIComponent(this.espressoDevice.id);
    const full = await this.soloJson<EspressoDevice>(`/devices/${id}`, {}, "device read");
    this.espressoDevice = { ...this.espressoDevice, ...full };
    return this.espressoDevice;
  }

  private async espressoId(): Promise<string> {
    if (!this.espressoDevice) await this.getEspressoDevice();
    return encodeURIComponent(this.espressoDevice!.id);
  }

  /** Factory ("fellow"), Drops and the account's device-bound custom profiles. */
  async listEspressoProfiles(): Promise<EspressoProfile[]> {
    const id = await this.espressoId();
    const list = await this.soloJson<EspressoProfile[]>(`/devices/${id}/profiles`, {}, "profile list");
    return Array.isArray(list) ? list : [];
  }

  async findEspressoProfile(idOrTitle: string): Promise<EspressoProfile | null> {
    const all = await this.listEspressoProfiles();
    const want = idOrTitle.trim().toLowerCase();
    return (
      all.find((p) => p.id === idOrTitle) ??
      all.find((p) => (p.title ?? "").trim().toLowerCase() === want) ??
      null
    );
  }

  async createEspressoProfile(payload: Record<string, unknown>): Promise<EspressoProfile> {
    const id = await this.espressoId();
    return this.soloJson<EspressoProfile>(
      `/devices/${id}/profiles`,
      { method: "POST", body: JSON.stringify({ ...payload, settingsVersion: nowVersion() }) },
      "profile create",
    );
  }

  /** PATCH validates the whole DTO, so callers send the full merged profile. */
  async updateEspressoProfile(profileId: string, payload: Record<string, unknown>): Promise<EspressoProfile> {
    const id = await this.espressoId();
    return this.soloJson<EspressoProfile>(
      `/devices/${id}/profiles/${encodeURIComponent(profileId)}`,
      { method: "PATCH", body: JSON.stringify({ ...payload, settingsVersion: nowVersion() }) },
      "profile update",
    );
  }

  /** DELETE needs a settingsVersion body or Fellow answers 400. */
  async deleteEspressoProfile(profileId: string): Promise<void> {
    const id = await this.espressoId();
    await this.soloJson(
      `/devices/${id}/profiles/${encodeURIComponent(profileId)}`,
      { method: "DELETE", body: JSON.stringify({ settingsVersion: nowVersion() }) },
      "profile delete",
    );
  }

  async setActiveEspressoProfile(profileId: string): Promise<void> {
    const id = await this.espressoId();
    await this.soloJson(
      `/devices/${id}/active-profile`,
      { method: "PATCH", body: JSON.stringify({ profileId, settingsVersion: nowVersion() }) },
      "set active profile",
    );
  }

  /** Permanent, non-revocable snapshot link. */
  async shareEspressoProfile(profileId: string): Promise<string> {
    const id = await this.espressoId();
    const body = await this.soloJson<{ link?: string }>(
      `/devices/${id}/profiles/${encodeURIComponent(profileId)}/share`,
      { method: "POST" },
      "share",
    );
    if (!body?.link) throw new FellowApiError("Fellow returned no brew.link", 500, body);
    return body.link;
  }

  // ============================================================
  // Schedules — recurring brews triggered by the device
  // ============================================================

  async listSchedules(): Promise<FellowSchedule[]> {
    const { id } = await this.getDevice();
    const r = await fetch(`${BASE_URL}/devices/${id}/schedules`, { headers: this.headers() });
    if (!r.ok) {
      throw new FellowApiError("Failed to list schedules", r.status, await r.text());
    }
    return (await r.json()) as FellowSchedule[];
  }

  async createSchedule(schedule: Omit<FellowSchedule, "id">): Promise<FellowSchedule> {
    const { id } = await this.getDevice();
    const r = await fetch(`${BASE_URL}/devices/${id}/schedules`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(schedule),
    });
    const body = (await r.json()) as FellowSchedule & { message?: string };
    if (!r.ok || !body.id) {
      throw new FellowApiError(body.message || "Failed to create schedule", r.status, body);
    }
    return body;
  }

  async deleteSchedule(scheduleId: string): Promise<void> {
    const { id } = await this.getDevice();
    const r = await fetch(`${BASE_URL}/devices/${id}/schedules/${scheduleId}`, {
      method: "DELETE",
      headers: this.headers(),
    });
    if (!r.ok) {
      throw new FellowApiError(
        `Failed to delete schedule ${scheduleId}`,
        r.status,
        await r.text(),
      );
    }
  }

  async toggleSchedule(scheduleId: string, enabled: boolean): Promise<void> {
    const { id } = await this.getDevice();
    const r = await fetch(`${BASE_URL}/devices/${id}/schedules/${scheduleId}`, {
      method: "PATCH",
      headers: this.headers(),
      body: JSON.stringify({ enabled }),
    });
    if (!r.ok) {
      throw new FellowApiError(
        `Failed to toggle schedule ${scheduleId}`,
        r.status,
        await r.text(),
      );
    }
  }
}

export interface FellowSchedule {
  id?: string;
  /** 7 booleans, Sunday through Saturday */
  days: boolean[];
  /** seconds since midnight in the device's local time, 0–86399 */
  secondFromStartOfTheDay: number;
  enabled: boolean;
  /** brew volume in milliliters, 150–1500 */
  amountOfWater: number;
  /** profile id, must match /^(p|plocal)\d+$/ */
  profileId: string;
}

/** Fellow's last-write-wins token: client-clock UNIX seconds. */
function nowVersion(): number {
  return Math.floor(Date.now() / 1000);
}

export interface EspressoDevice {
  id: string;
  displayName?: string;
  deviceType?: string;
  firmwareVersion?: string;
  isConnected?: boolean;
  activeProfileId?: string;
  metricUnit?: boolean;
  [key: string]: unknown;
}

export interface EspressoStage {
  duration: number;
  pressure: number;
}

export interface EspressoProfile {
  id?: string;
  title?: string;
  notes?: string | null;
  roasterName?: string | null;
  grindSize?: number;
  dose?: number;
  ratio?: number;
  temperature?: number;
  adaptive?: boolean;
  decliningTemp?: string;
  transition?: string;
  preInfusionEnabled?: boolean;
  preInfusionHoldPressure?: number | null;
  preInfusionFillFlowRate?: number | null;
  preInfusionDuration?: number | null;
  infusion?: EspressoStage[];
  rampDownEnabled?: boolean;
  rampDownEndPressure?: number | null;
  rampDownDuration?: number | null;
  folder?: string;
  isDefaultProfile?: boolean;
  [key: string]: unknown;
}
