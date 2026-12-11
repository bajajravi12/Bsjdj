/**
 * Firebase Realtime Database REST adapter for Cloudflare Workers.
 *
 * All access is server-side. Never expose FIREBASE_SERVICE_ACCOUNT_JSON
 * to the browser or commit its contents.
 */
export interface FirebaseServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
  project_id: string;
}

let cachedAccessToken = "";
let cachedAccessTokenExpiresAt = 0;

const base64Url = (bytes: Uint8Array): string => {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
};

const encodeJson = (value: unknown): string =>
  base64Url(new TextEncoder().encode(JSON.stringify(value)));

const pemToBytes = (pem: string): Uint8Array => {
  const body = pem
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s/g, "");
  const binary = atob(body);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
};

async function createGoogleAccessToken(account: FirebaseServiceAccount): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (cachedAccessToken && cachedAccessTokenExpiresAt > now + 60) {
    return cachedAccessToken;
  }

  const header = encodeJson({ alg: "RS256", typ: "JWT" });
  const claims = encodeJson({
    iss: account.client_email,
    scope: "https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email",
    aud: account.token_uri || "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  });
  const unsigned = header + "." + claims;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToBytes(account.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(unsigned)
  );
  const assertion = unsigned + "." + base64Url(new Uint8Array(signature));

  const response = await fetch(account.token_uri || "https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  const result: any = await response.json().catch(() => ({}));
  if (!response.ok || !result.access_token) {
    throw new Error("Firebase OAuth token exchange failed (" + response.status + ")");
  }
  cachedAccessToken = result.access_token;
  cachedAccessTokenExpiresAt = now + Number(result.expires_in || 3600);
  return cachedAccessToken;
}

export class FirebaseRealtimeDatabase {
  private readonly databaseUrl: string;
  private readonly account: FirebaseServiceAccount;

  constructor(databaseUrl: string, serviceAccountJson: string) {
    this.databaseUrl = databaseUrl.replace(/\/+$/, "");
    this.account = JSON.parse(serviceAccountJson) as FirebaseServiceAccount;
    if (!this.account.client_email || !this.account.private_key || !this.account.project_id) {
      throw new Error("Firebase service account JSON is missing required fields");
    }
  }

  private async request<T>(
    path: string,
    init: RequestInit = {},
    query: Record<string, string> = {}
  ): Promise<T> {
    const token = await createGoogleAccessToken(this.account);
    const cleanPath = path.split("/").filter(Boolean).map(encodeURIComponent).join("/");
    const requestUrl = new URL(this.databaseUrl + "/" + cleanPath + ".json");
    requestUrl.searchParams.set("access_token", token);
    for (const [key, value] of Object.entries(query)) {
      requestUrl.searchParams.set(key, value);
    }
    const response = await fetch(
      requestUrl.toString(),
      { ...init, headers: { "Content-Type": "application/json", ...(init.headers || {}) } }
    );
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error("Firebase RTDB request failed (" + response.status + "): " + detail.slice(0, 240));
    }
    if (response.status === 204) return null as T;
    return await response.json() as T;
  }

  get<T>(path: string): Promise<T | null> {
    return this.request<T | null>(path);
  }

  getLatest<T>(path: string, limit: number, orderBy = "isoDate"): Promise<T | null> {
    return this.request<T | null>(path, {}, {
      orderBy: JSON.stringify(orderBy),
      limitToLast: String(Math.max(1, Math.min(100, Math.floor(limit)))),
    });
  }

  getByFieldValue<T>(path: string, field: string, value: string): Promise<T | null> {
    return this.request<T | null>(path, {}, {
      orderBy: JSON.stringify(field),
      equalTo: JSON.stringify(value),
    });
  }

  put<T>(path: string, value: unknown): Promise<T> {
    return this.request<T>(path, { method: "PUT", body: JSON.stringify(value) });
  }

  patch<T>(path: string, value: unknown): Promise<T> {
    return this.request<T>(path, { method: "PATCH", body: JSON.stringify(value) });
  }

  delete<T>(path: string): Promise<T> {
    return this.request<T>(path, { method: "DELETE" });
  }
}
