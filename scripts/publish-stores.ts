import { createHash, createHmac, createSign, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FIREFOX_ADDON_GUID, RELEASE_VERSION } from "../config/release.ts";
import { DEFAULT_BUILD_URLS } from "../config/urls.ts";

export type StoreTarget = "firefox" | "edge" | "chrome";
export const ALL_STORES: readonly StoreTarget[] = ["firefox", "edge", "chrome"];

export interface PublishCliOptions {
  stores: StoreTarget[];
  draft: boolean;
  dryRun: boolean;
  envFile: string;
  notes: string;
}

export interface StoreArtifacts {
  version: string;
  chromeZip: string;
  edgeZip: string;
  firefoxZip: string;
  firefoxSourceZip: string;
}

export interface GoogleServiceAccount {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

export interface StoreCredentials {
  firefox?: {
    jwtIssuer: string;
    jwtSecret: string;
  };
  edge?: {
    productId: string;
    clientId: string;
    apiKey: string;
  };
  chrome?: {
    publisherId: string;
    serviceAccount: GoogleServiceAccount;
  };
}

export interface PublishContext {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
}

const DEFAULT_POLL_INTERVAL_MS = 3_000;
const DEFAULT_POLL_TIMEOUT_MS = 5 * 60_000;
const CHROME_SCOPE = "https://www.googleapis.com/auth/chromewebstore";
const DEFAULT_GOOGLE_TOKEN_URI = "https://oauth2.googleapis.com/token";
const DEFAULT_FIREFOX_LICENSE = "GPL-3.0-only";
const DEFAULT_REVIEW_NOTES =
  "Built from checked-in TypeScript and Svelte sources; see packages/jelly-party-extension/SOURCE-REVIEW.md in the source archive.";

export function defaultEnvFilePath(homeDir = os.homedir()): string {
  return path.join(homeDir, ".config", "jelly-party", "store-publish.env");
}

export function parseCliArgs(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
  homeDir = os.homedir(),
): PublishCliOptions {
  let stores: StoreTarget[] = [...ALL_STORES];
  let draft = false;
  let dryRun = false;
  let envFile = env.JELLY_STORE_ENV_FILE || defaultEnvFilePath(homeDir);
  let notes = DEFAULT_REVIEW_NOTES;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") {
      continue;
    }
    if (arg === "--draft") {
      draft = true;
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--only" || arg.startsWith("--only=")) {
      const raw = arg === "--only" ? argv[++index] : arg.slice("--only=".length);
      if (!raw) throw new Error("--only requires a comma-separated list of stores");
      const parsed = raw
        .split(",")
        .map((item) => item.trim().toLowerCase())
        .filter(Boolean);
      if (parsed.length === 0) throw new Error("--only must specify at least one store");
      const unique: StoreTarget[] = [];
      for (const store of parsed) {
        if (!isStoreTarget(store)) {
          throw new Error(`Unknown store "${store}". Expected one of: ${ALL_STORES.join(", ")}`);
        }
        if (!unique.includes(store)) unique.push(store);
      }
      stores = unique;
      continue;
    }
    if (arg === "--env-file" || arg.startsWith("--env-file=")) {
      const raw = arg === "--env-file" ? argv[++index] : arg.slice("--env-file=".length);
      if (!raw) throw new Error("--env-file requires a path");
      envFile = raw;
      continue;
    }
    if (arg === "--notes" || arg.startsWith("--notes=")) {
      const raw = arg === "--notes" ? argv[++index] : arg.slice("--notes=".length);
      if (raw === undefined) throw new Error("--notes requires text");
      notes = raw;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      printUsage();
      process.exit(0);
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  return { stores, draft, dryRun, envFile, notes };
}

function isStoreTarget(value: string): value is StoreTarget {
  return value === "firefox" || value === "edge" || value === "chrome";
}

function printUsage(): void {
  console.log(
    [
      "Usage: vp run publish:stores -- [options]",
      "",
      "Options:",
      "  --only <list>       Comma-separated stores: firefox,edge,chrome (default: all)",
      "  --draft             Upload and validate packages without submitting for review",
      "  --dry-run           Verify archives and store API auth without uploading",
      "  --env-file <path>   Credential env file (default: ~/.config/jelly-party/store-publish.env)",
      "  --notes <text>      Optional reviewer/certification notes",
    ].join("\n"),
  );
}

export function parseEnvFile(contents: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

export async function loadMergedEnv(
  envFile: string,
  processEnv: Record<string, string | undefined> = process.env,
): Promise<Record<string, string | undefined>> {
  const fileValues = existsSync(envFile) ? parseEnvFile(await readFile(envFile, "utf8")) : {};
  const merged: Record<string, string | undefined> = { ...fileValues };
  for (const [key, value] of Object.entries(processEnv)) {
    if (value !== undefined && value !== "") {
      merged[key] = value;
    }
  }
  return merged;
}

export async function resolveCredentials(
  stores: readonly StoreTarget[],
  env: Record<string, string | undefined>,
): Promise<StoreCredentials> {
  const credentials: StoreCredentials = {};
  const missing: string[] = [];

  if (stores.includes("firefox")) {
    const jwtIssuer = env.AMO_JWT_ISSUER?.trim();
    const jwtSecret = env.AMO_JWT_SECRET?.trim();
    if (!jwtIssuer) missing.push("AMO_JWT_ISSUER");
    if (!jwtSecret) missing.push("AMO_JWT_SECRET");
    if (jwtIssuer && jwtSecret) {
      credentials.firefox = { jwtIssuer, jwtSecret };
    }
  }

  if (stores.includes("edge")) {
    const productId = env.EDGE_PRODUCT_ID?.trim();
    const clientId = env.EDGE_CLIENT_ID?.trim();
    const apiKey = env.EDGE_API_KEY?.trim();
    if (!productId) missing.push("EDGE_PRODUCT_ID");
    if (!clientId) missing.push("EDGE_CLIENT_ID");
    if (!apiKey) missing.push("EDGE_API_KEY");
    if (productId && clientId && apiKey) {
      credentials.edge = { productId, clientId, apiKey };
    }
  }

  if (stores.includes("chrome")) {
    const publisherId = env.CHROME_PUBLISHER_ID?.trim();
    const saFile = env.CHROME_SERVICE_ACCOUNT_FILE?.trim();
    const saInline = env.CHROME_SERVICE_ACCOUNT_JSON?.trim();
    if (!publisherId) missing.push("CHROME_PUBLISHER_ID");
    if (!saFile && !saInline) {
      missing.push("CHROME_SERVICE_ACCOUNT_FILE (or CHROME_SERVICE_ACCOUNT_JSON)");
    }
    if (publisherId && (saFile || saInline)) {
      const resolvedSaFile = saFile?.startsWith("~/")
        ? path.join(os.homedir(), saFile.slice(2))
        : saFile;
      const rawJson = saInline || (await readFile(resolvedSaFile!, "utf8"));
      const parsed = JSON.parse(rawJson) as Partial<GoogleServiceAccount>;
      if (!parsed.client_email || !parsed.private_key) {
        throw new Error("Chrome service account JSON must contain client_email and private_key");
      }
      credentials.chrome = {
        publisherId,
        serviceAccount: {
          client_email: parsed.client_email,
          private_key: parsed.private_key,
          token_uri: parsed.token_uri || DEFAULT_GOOGLE_TOKEN_URI,
        },
      };
    }
  }

  if (missing.length > 0) {
    throw new Error(`Missing required store publishing credentials: ${missing.join(", ")}`);
  }

  return credentials;
}

export function extractChromeItemId(chromeStoreUrl: string): string {
  const parsed = new URL(chromeStoreUrl);
  const segments = parsed.pathname.split("/").filter(Boolean);
  const itemId = segments.at(-1);
  if (!itemId || !/^[a-p]{32}$/.test(itemId)) {
    throw new Error(`Could not extract a valid Chrome item ID from ${chromeStoreUrl}`);
  }
  return itemId;
}

export function extractOperationId(locationHeader: string | null): string {
  if (!locationHeader) {
    throw new Error("Microsoft Edge API response did not include a Location header");
  }
  const trimmed = locationHeader.trim().replace(/\/+$/, "");
  const operationId = trimmed.split("/").at(-1);
  if (!operationId) {
    throw new Error(`Could not parse operation ID from Location header: ${locationHeader}`);
  }
  return operationId;
}

export function createAmoJwt(
  issuer: string,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
  jti = randomBytes(16).toString("hex"),
): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      iss: issuer,
      jti,
      iat: nowSeconds,
      exp: nowSeconds + 60,
    }),
  ).toString("base64url");
  const signature = createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${signature}`;
}

export function createGoogleJwtAssertion(
  serviceAccount: GoogleServiceAccount,
  scope = CHROME_SCOPE,
  nowSeconds = Math.floor(Date.now() / 1000),
): string {
  const tokenUri = serviceAccount.token_uri || DEFAULT_GOOGLE_TOKEN_URI;
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      iss: serviceAccount.client_email,
      scope,
      aud: tokenUri,
      iat: nowSeconds,
      exp: nowSeconds + 3600,
    }),
  ).toString("base64url");
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  const signature = signer.sign(serviceAccount.private_key, "base64url");
  return `${header}.${payload}.${signature}`;
}

export function resolveArtifacts(rootDir: string, version = RELEASE_VERSION): StoreArtifacts {
  const artifactsDir = path.join(rootDir, "artifacts");
  return {
    version,
    chromeZip: path.join(artifactsDir, `jelly-party-${version}-chrome.zip`),
    edgeZip: path.join(artifactsDir, `jelly-party-${version}-edge.zip`),
    firefoxZip: path.join(artifactsDir, `jelly-party-${version}-firefox.zip`),
    firefoxSourceZip: path.join(artifactsDir, `jelly-party-${version}-firefox-source.zip`),
  };
}

async function readArtifactBytes(filePath: string): Promise<{ bytes: Buffer; sha256: string }> {
  let bytes: Buffer;
  try {
    bytes = await readFile(filePath);
  } catch (error) {
    throw new Error(`Missing release archive ${filePath}. Run \`vp run build\` first.`, {
      cause: error,
    });
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { bytes, sha256 };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readJsonOrText(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export async function publishFirefox(
  options: {
    addonGuid: string;
    version: string;
    firefoxZipPath: string;
    firefoxSourceZipPath: string;
    jwtIssuer: string;
    jwtSecret: string;
    draft: boolean;
    dryRun: boolean;
    notes: string;
  },
  context: PublishContext = {},
): Promise<{ status: string; version: string; versionId?: number; uploadUuid?: string }> {
  const fetchImpl = context.fetchImpl ?? fetch;
  const sleep = context.sleep ?? defaultSleep;
  const log = context.log ?? console.log;
  const pollIntervalMs = context.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const pollTimeoutMs = context.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS;
  const baseUrl = "https://addons.mozilla.org/api/v5";
  const encodedGuid = encodeURIComponent(options.addonGuid);
  const authHeader = () => ({
    Authorization: `JWT ${createAmoJwt(options.jwtIssuer, options.jwtSecret)}`,
  });

  const extensionArchive = await readArtifactBytes(options.firefoxZipPath);
  const sourceArchive = await readArtifactBytes(options.firefoxSourceZipPath);

  const infoResponse = await fetchImpl(`${baseUrl}/addons/addon/${encodedGuid}/`, {
    headers: authHeader(),
  });
  const infoPayload = (await readJsonOrText(infoResponse)) as {
    slug?: string;
    current_version?: { version?: string; license?: { slug?: string } };
  };
  if (!infoResponse.ok) {
    throw new Error(
      `Firefox AMO lookup failed (${infoResponse.status}): ${JSON.stringify(infoPayload)}`,
    );
  }
  const liveVersion = infoPayload.current_version?.version ?? "unknown";
  const licenseSlug = infoPayload.current_version?.license?.slug || DEFAULT_FIREFOX_LICENSE;
  log(
    `[firefox] Authenticated as ${infoPayload.slug ?? options.addonGuid} (live: ${liveVersion}, license: ${licenseSlug})`,
  );

  if (options.dryRun) {
    log(
      `[firefox] dry-run: would upload ${path.basename(options.firefoxZipPath)} (${extensionArchive.sha256.slice(0, 12)}) and ${path.basename(options.firefoxSourceZipPath)} (${sourceArchive.sha256.slice(0, 12)}) for v${options.version}`,
    );
    return { status: "dry-run", version: options.version };
  }

  if (liveVersion === options.version) {
    throw new Error(`Firefox AMO already has version ${options.version} live`);
  }

  const uploadForm = new FormData();
  uploadForm.append(
    "upload",
    new Blob([new Uint8Array(extensionArchive.bytes)], { type: "application/zip" }),
    path.basename(options.firefoxZipPath),
  );
  uploadForm.append("channel", "listed");

  const uploadResponse = await fetchImpl(`${baseUrl}/addons/upload/`, {
    method: "POST",
    headers: authHeader(),
    body: uploadForm,
  });
  const uploadPayload = (await readJsonOrText(uploadResponse)) as {
    uuid?: string;
    processed?: boolean;
    valid?: boolean;
    validation?: unknown;
  };
  if (!uploadResponse.ok || !uploadPayload?.uuid) {
    throw new Error(
      `Firefox AMO upload failed (${uploadResponse.status}): ${JSON.stringify(uploadPayload)}`,
    );
  }
  const uploadUuid = uploadPayload.uuid;
  log(
    `[firefox] Uploaded extension archive (upload UUID: ${uploadUuid}); waiting for validation...`,
  );

  const deadline = Date.now() + pollTimeoutMs;
  let uploadState = uploadPayload;
  while (!uploadState.processed) {
    if (Date.now() > deadline) {
      throw new Error(`Firefox AMO validation timed out for upload ${uploadUuid}`);
    }
    await sleep(pollIntervalMs);
    const pollResponse = await fetchImpl(`${baseUrl}/addons/upload/${uploadUuid}/`, {
      headers: authHeader(),
    });
    const pollPayload = (await readJsonOrText(pollResponse)) as typeof uploadPayload;
    if (!pollResponse.ok) {
      throw new Error(
        `Firefox AMO validation poll failed (${pollResponse.status}): ${JSON.stringify(pollPayload)}`,
      );
    }
    uploadState = pollPayload;
  }

  if (!uploadState.valid) {
    throw new Error(
      `Firefox AMO rejected extension archive: ${JSON.stringify(uploadState.validation ?? uploadState)}`,
    );
  }
  log(`[firefox] Extension archive passed AMO validation.`);

  if (options.draft) {
    log(`[firefox] Draft mode: skipping listed version creation for v${options.version}.`);
    return { status: "validated-draft", version: options.version, uploadUuid };
  }

  const versionForm = new FormData();
  versionForm.append("upload", uploadUuid);
  versionForm.append(
    "source",
    new Blob([new Uint8Array(sourceArchive.bytes)], { type: "application/zip" }),
    path.basename(options.firefoxSourceZipPath),
  );
  versionForm.append("license", licenseSlug);
  if (options.notes.trim()) {
    versionForm.append("approval_notes", options.notes.trim());
  }

  const versionResponse = await fetchImpl(`${baseUrl}/addons/addon/${encodedGuid}/versions/`, {
    method: "POST",
    headers: authHeader(),
    body: versionForm,
  });
  const versionPayload = (await readJsonOrText(versionResponse)) as {
    id?: number;
    version?: string;
  };
  if (!versionResponse.ok) {
    throw new Error(
      `Firefox AMO version creation failed (${versionResponse.status}): ${JSON.stringify(versionPayload)}`,
    );
  }

  log(
    `[firefox] Submitted v${versionPayload.version ?? options.version} (version ID: ${versionPayload.id ?? "unknown"}) with source archive.`,
  );
  return {
    status: "submitted",
    version: versionPayload.version ?? options.version,
    versionId: versionPayload.id,
    uploadUuid,
  };
}

export async function publishEdge(
  options: {
    productId: string;
    clientId: string;
    apiKey: string;
    version: string;
    edgeZipPath: string;
    draft: boolean;
    dryRun: boolean;
    notes: string;
  },
  context: PublishContext = {},
): Promise<{
  status: string;
  version: string;
  uploadOperationId?: string;
  publishOperationId?: string;
}> {
  const fetchImpl = context.fetchImpl ?? fetch;
  const sleep = context.sleep ?? defaultSleep;
  const log = context.log ?? console.log;
  const pollIntervalMs = context.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const pollTimeoutMs = context.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS;
  const baseUrl = `https://api.addons.microsoftedge.microsoft.com/v1/products/${encodeURIComponent(options.productId)}`;
  const authHeaders = {
    Authorization: `ApiKey ${options.apiKey}`,
    "X-ClientID": options.clientId,
  };

  const edgeArchive = await readArtifactBytes(options.edgeZipPath);

  if (options.dryRun) {
    const probeResponse = await fetchImpl(
      `${baseUrl}/submissions/operations/00000000-0000-0000-0000-000000000000`,
      { headers: authHeaders },
    );
    if (probeResponse.status === 401 || probeResponse.status === 403) {
      throw new Error(
        `Microsoft Edge API authentication failed (${probeResponse.status}): ${JSON.stringify(await readJsonOrText(probeResponse))}`,
      );
    }
    log(
      `[edge] dry-run: API auth accepted; would upload ${path.basename(options.edgeZipPath)} (${edgeArchive.sha256.slice(0, 12)}) for v${options.version}`,
    );
    return { status: "dry-run", version: options.version };
  }

  const uploadResponse = await fetchImpl(`${baseUrl}/submissions/draft/package`, {
    method: "POST",
    headers: {
      ...authHeaders,
      "Content-Type": "application/zip",
    },
    body: new Uint8Array(edgeArchive.bytes),
  });
  if (uploadResponse.status !== 202) {
    throw new Error(
      `Microsoft Edge package upload failed (${uploadResponse.status}): ${JSON.stringify(await readJsonOrText(uploadResponse))}`,
    );
  }
  const uploadOperationId = extractOperationId(uploadResponse.headers.get("Location"));
  log(`[edge] Uploaded draft package (operation: ${uploadOperationId}); waiting for validation...`);

  await pollEdgeOperation(
    `${baseUrl}/submissions/draft/package/operations/${encodeURIComponent(uploadOperationId)}`,
    authHeaders,
    "package upload",
    { fetchImpl, sleep, pollIntervalMs, pollTimeoutMs },
  );
  log(`[edge] Draft package validated.`);

  if (options.draft) {
    log(`[edge] Draft mode: skipping submission for v${options.version}.`);
    return { status: "draft-uploaded", version: options.version, uploadOperationId };
  }

  const publishResponse = await fetchImpl(`${baseUrl}/submissions`, {
    method: "POST",
    headers: {
      ...authHeaders,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ notes: options.notes }),
  });
  if (publishResponse.status !== 202) {
    throw new Error(
      `Microsoft Edge publish submission failed (${publishResponse.status}): ${JSON.stringify(await readJsonOrText(publishResponse))}`,
    );
  }
  const publishOperationId = extractOperationId(publishResponse.headers.get("Location"));
  log(
    `[edge] Submitted for certification (operation: ${publishOperationId}); waiting for status...`,
  );

  await pollEdgeOperation(
    `${baseUrl}/submissions/operations/${encodeURIComponent(publishOperationId)}`,
    authHeaders,
    "publish submission",
    { fetchImpl, sleep, pollIntervalMs, pollTimeoutMs },
  );
  log(`[edge] Certification submission accepted for v${options.version}.`);
  return {
    status: "submitted",
    version: options.version,
    uploadOperationId,
    publishOperationId,
  };
}

async function pollEdgeOperation(
  url: string,
  headers: Record<string, string>,
  label: string,
  context: Required<
    Pick<PublishContext, "fetchImpl" | "sleep" | "pollIntervalMs" | "pollTimeoutMs">
  >,
): Promise<void> {
  const deadline = Date.now() + context.pollTimeoutMs;
  while (true) {
    const response = await context.fetchImpl(url, { headers });
    const payload = (await readJsonOrText(response)) as {
      status?: string;
      message?: string;
      errorCode?: string;
      errors?: unknown;
    };
    if (!response.ok) {
      throw new Error(
        `Microsoft Edge ${label} status poll failed (${response.status}): ${JSON.stringify(payload)}`,
      );
    }
    if (payload?.status === "Succeeded") return;
    if (payload?.status && payload.status !== "InProgress") {
      throw new Error(`Microsoft Edge ${label} failed: ${JSON.stringify(payload)}`);
    }
    if (Date.now() > deadline) {
      throw new Error(`Microsoft Edge ${label} timed out`);
    }
    await context.sleep(context.pollIntervalMs);
  }
}

export async function publishChrome(
  options: {
    publisherId: string;
    itemId: string;
    serviceAccount: GoogleServiceAccount;
    version: string;
    chromeZipPath: string;
    draft: boolean;
    dryRun: boolean;
  },
  context: PublishContext = {},
): Promise<{ status: string; version: string; state?: string }> {
  const fetchImpl = context.fetchImpl ?? fetch;
  const sleep = context.sleep ?? defaultSleep;
  const log = context.log ?? console.log;
  const pollIntervalMs = context.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const pollTimeoutMs = context.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS;

  const chromeArchive = await readArtifactBytes(options.chromeZipPath);

  const tokenUri = options.serviceAccount.token_uri || DEFAULT_GOOGLE_TOKEN_URI;
  const assertion = createGoogleJwtAssertion(options.serviceAccount);
  const tokenResponse = await fetchImpl(tokenUri, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  const tokenPayload = (await readJsonOrText(tokenResponse)) as { access_token?: string };
  if (!tokenResponse.ok || !tokenPayload?.access_token) {
    throw new Error(
      `Chrome Web Store OAuth token exchange failed (${tokenResponse.status}): ${JSON.stringify(tokenPayload)}`,
    );
  }
  const authHeaders = { Authorization: `Bearer ${tokenPayload.access_token}` };
  const resourcePath = `publishers/${encodeURIComponent(options.publisherId)}/items/${encodeURIComponent(options.itemId)}`;

  const statusResponse = await fetchImpl(
    `https://chromewebstore.googleapis.com/v2/${resourcePath}:fetchStatus`,
    { headers: authHeaders },
  );
  const statusPayload = (await readJsonOrText(statusResponse)) as {
    publishedItemRevisionStatus?: {
      state?: string;
      distributionChannels?: Array<{ crxVersion?: string }>;
    };
    submittedItemRevisionStatus?: {
      state?: string;
      distributionChannels?: Array<{ crxVersion?: string }>;
    };
    lastAsyncUploadState?: string;
  };
  if (!statusResponse.ok) {
    throw new Error(
      `Chrome Web Store status check failed (${statusResponse.status}): ${JSON.stringify(statusPayload)}`,
    );
  }
  const liveVersion =
    statusPayload.publishedItemRevisionStatus?.distributionChannels?.[0]?.crxVersion ?? "unknown";
  log(`[chrome] Authenticated (item: ${options.itemId}, live: ${liveVersion})`);

  if (options.dryRun) {
    log(
      `[chrome] dry-run: would upload ${path.basename(options.chromeZipPath)} (${chromeArchive.sha256.slice(0, 12)}) for v${options.version}`,
    );
    return { status: "dry-run", version: options.version };
  }

  const uploadResponse = await fetchImpl(
    `https://chromewebstore.googleapis.com/upload/v2/${resourcePath}:upload`,
    {
      method: "POST",
      headers: {
        ...authHeaders,
        "Content-Type": "application/zip",
      },
      body: new Uint8Array(chromeArchive.bytes),
    },
  );
  const uploadPayload = (await readJsonOrText(uploadResponse)) as {
    crxVersion?: string;
    uploadState?: string;
  };
  if (!uploadResponse.ok) {
    throw new Error(
      `Chrome Web Store upload failed (${uploadResponse.status}): ${JSON.stringify(uploadPayload)}`,
    );
  }

  let uploadState = uploadPayload.uploadState;
  const deadline = Date.now() + pollTimeoutMs;
  while (uploadState === "IN_PROGRESS") {
    if (Date.now() > deadline) {
      throw new Error("Chrome Web Store async upload timed out");
    }
    await sleep(pollIntervalMs);
    const pollResponse = await fetchImpl(
      `https://chromewebstore.googleapis.com/v2/${resourcePath}:fetchStatus`,
      { headers: authHeaders },
    );
    const pollPayload = (await readJsonOrText(pollResponse)) as {
      lastAsyncUploadState?: string;
    };
    if (!pollResponse.ok) {
      throw new Error(
        `Chrome Web Store upload poll failed (${pollResponse.status}): ${JSON.stringify(pollPayload)}`,
      );
    }
    uploadState = pollPayload.lastAsyncUploadState;
  }

  if (uploadState !== "SUCCEEDED") {
    throw new Error(`Chrome Web Store upload did not succeed: ${JSON.stringify(uploadPayload)}`);
  }
  if (uploadPayload.crxVersion && uploadPayload.crxVersion !== options.version) {
    throw new Error(
      `Chrome Web Store uploaded version ${uploadPayload.crxVersion}, expected ${options.version}`,
    );
  }
  log(`[chrome] Uploaded v${uploadPayload.crxVersion ?? options.version}.`);

  if (options.draft) {
    log(`[chrome] Draft mode: skipping publish for v${options.version}.`);
    return { status: "draft-uploaded", version: options.version };
  }

  const publishResponse = await fetchImpl(
    `https://chromewebstore.googleapis.com/v2/${resourcePath}:publish`,
    {
      method: "POST",
      headers: {
        ...authHeaders,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
    },
  );
  const publishPayload = (await readJsonOrText(publishResponse)) as { state?: string };
  if (!publishResponse.ok) {
    throw new Error(
      `Chrome Web Store publish failed (${publishResponse.status}): ${JSON.stringify(publishPayload)}`,
    );
  }
  log(
    `[chrome] Submitted v${options.version} for review (state: ${publishPayload.state ?? "unknown"}).`,
  );
  return { status: "submitted", version: options.version, state: publishPayload.state };
}

async function main(): Promise<void> {
  const cli = parseCliArgs(process.argv.slice(2));
  const mergedEnv = await loadMergedEnv(cli.envFile);
  const credentials = await resolveCredentials(cli.stores, mergedEnv);
  const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const artifacts = resolveArtifacts(rootDir, RELEASE_VERSION);
  const chromeItemId = extractChromeItemId(DEFAULT_BUILD_URLS.chromeStore);

  console.log(
    `Publishing Jelly Party ${artifacts.version} (${cli.dryRun ? "dry-run" : cli.draft ? "draft" : "submit"}) to: ${cli.stores.join(", ")}`,
  );

  for (const store of cli.stores) {
    if (store === "firefox") {
      await publishFirefox({
        addonGuid: FIREFOX_ADDON_GUID,
        version: artifacts.version,
        firefoxZipPath: artifacts.firefoxZip,
        firefoxSourceZipPath: artifacts.firefoxSourceZip,
        jwtIssuer: credentials.firefox!.jwtIssuer,
        jwtSecret: credentials.firefox!.jwtSecret,
        draft: cli.draft,
        dryRun: cli.dryRun,
        notes: cli.notes,
      });
    } else if (store === "edge") {
      await publishEdge({
        productId: credentials.edge!.productId,
        clientId: credentials.edge!.clientId,
        apiKey: credentials.edge!.apiKey,
        version: artifacts.version,
        edgeZipPath: artifacts.edgeZip,
        draft: cli.draft,
        dryRun: cli.dryRun,
        notes: cli.notes,
      });
    } else if (store === "chrome") {
      await publishChrome({
        publisherId: credentials.chrome!.publisherId,
        itemId: chromeItemId,
        serviceAccount: credentials.chrome!.serviceAccount,
        version: artifacts.version,
        chromeZipPath: artifacts.chromeZip,
        draft: cli.draft,
        dryRun: cli.dryRun,
      });
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
