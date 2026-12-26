import { createHmac, createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { DEFAULT_BUILD_URLS } from "../config/urls.ts";
import {
  createAmoJwt,
  createGoogleJwtAssertion,
  extractChromeItemId,
  extractOperationId,
  parseCliArgs,
  parseEnvFile,
  publishChrome,
  publishEdge,
  publishFirefox,
  resolveCredentials,
} from "./publish-stores.ts";

const tempDirs: string[] = [];

function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.href : input.url;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "jelly-party-publish-test-"));
  tempDirs.push(dir);
  return dir;
}

describe("publish-stores helpers", () => {
  it("parses CLI options and validates store selections", () => {
    expect(parseCliArgs([], {}, "/tmp/home")).toMatchObject({
      stores: ["firefox", "edge", "chrome"],
      draft: false,
      dryRun: false,
      envFile: "/tmp/home/.config/jelly-party/store-publish.env",
    });

    expect(
      parseCliArgs(
        ["--only", "chrome,firefox,chrome", "--draft", "--dry-run", "--notes", "Release test"],
        {},
        "/tmp/home",
      ),
    ).toMatchObject({
      stores: ["chrome", "firefox"],
      draft: true,
      dryRun: true,
      notes: "Release test",
    });

    expect(() => parseCliArgs(["--only", "safari"])).toThrow("Unknown store");
  });

  it("parses env files while ignoring comments and quotes", () => {
    expect(
      parseEnvFile(
        [
          "# comment",
          "AMO_JWT_ISSUER=user:123:45",
          'EDGE_PRODUCT_ID="11111111-2222-3333-4444-555555555555"',
          "CHROME_PUBLISHER_ID='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'",
        ].join("\n"),
      ),
    ).toEqual({
      AMO_JWT_ISSUER: "user:123:45",
      EDGE_PRODUCT_ID: "11111111-2222-3333-4444-555555555555",
      CHROME_PUBLISHER_ID: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    });
  });

  it("extracts Chrome item ID from the canonical store URL and Edge operation IDs from Location", () => {
    expect(extractChromeItemId(DEFAULT_BUILD_URLS.chromeStore)).toBe(
      "aiecbkandfgpphpdilbaaagnampmdgpd",
    );
    expect(() => extractChromeItemId("https://chromewebstore.google.com/detail/bad")).toThrow(
      "Chrome item ID",
    );

    expect(extractOperationId("9f7e1c2b-1234-4567-89ab-cdef01234567")).toBe(
      "9f7e1c2b-1234-4567-89ab-cdef01234567",
    );
    expect(
      extractOperationId(
        "https://api.addons.microsoftedge.microsoft.com/v1/products/p/submissions/operations/op-123/",
      ),
    ).toBe("op-123");
    expect(() => extractOperationId(null)).toThrow("Location header");
  });

  it("signs valid HS256 JWTs for AMO and RS256 assertions for Google OAuth", () => {
    const amoToken = createAmoJwt("user:42:1", "super-secret", 1_700_000_000, "nonce-1");
    const [amoHeader, amoPayload, amoSignature] = amoToken.split(".");
    expect(JSON.parse(Buffer.from(amoPayload, "base64url").toString("utf8"))).toEqual({
      iss: "user:42:1",
      jti: "nonce-1",
      iat: 1_700_000_000,
      exp: 1_700_000_060,
    });
    const expectedSig = createHmac("sha256", "super-secret")
      .update(`${amoHeader}.${amoPayload}`)
      .digest("base64url");
    expect(amoSignature).toBe(expectedSig);

    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const googleAssertion = createGoogleJwtAssertion(
      { client_email: "bot@proj.iam.gserviceaccount.com", private_key: pem },
      undefined,
      1_700_000_000,
    );
    const [gHeader, gPayload, gSignature] = googleAssertion.split(".");
    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${gHeader}.${gPayload}`);
    expect(verifier.verify(publicKey, Buffer.from(gSignature, "base64url"))).toBe(true);
  });

  it("reports missing store credentials explicitly", async () => {
    await expect(resolveCredentials(["firefox", "edge"], { AMO_JWT_ISSUER: "x" })).rejects.toThrow(
      "AMO_JWT_SECRET, EDGE_PRODUCT_ID, EDGE_CLIENT_ID, EDGE_API_KEY",
    );
  });
});

describe("store publishing flows", () => {
  it("uploads, polls validation, and submits Firefox extension with source archive", async () => {
    const dir = await makeTempDir();
    const extPath = path.join(dir, "jelly-party-2.6.1-firefox.zip");
    const srcPath = path.join(dir, "jelly-party-2.6.1-firefox-source.zip");
    await writeFile(extPath, "ext-bytes");
    await writeFile(srcPath, "src-bytes");

    const calls: Array<{ url: string; method: string }> = [];
    let pollCount = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = requestUrl(input);
      const method = init?.method ?? "GET";
      calls.push({ url, method });

      if (url.endsWith("/addons/addon/%7Bguid%7D/") && method === "GET") {
        return Response.json({
          slug: "jelly-party",
          current_version: { version: "2.6.0", license: { slug: "GPL-3.0-only" } },
        });
      }
      if (url.endsWith("/addons/upload/") && method === "POST") {
        return Response.json({ uuid: "up-1", processed: false, valid: false }, { status: 201 });
      }
      if (url.endsWith("/addons/upload/up-1/") && method === "GET") {
        pollCount += 1;
        return Response.json({ uuid: "up-1", processed: pollCount >= 2, valid: pollCount >= 2 });
      }
      if (url.endsWith("/addons/addon/%7Bguid%7D/versions/") && method === "POST") {
        expect(init?.body).toBeInstanceOf(FormData);
        const form = init?.body as FormData;
        expect(form.get("upload")).toBe("up-1");
        expect(form.get("license")).toBe("GPL-3.0-only");
        expect(form.get("source")).toBeInstanceOf(Blob);
        return Response.json({ id: 99, version: "2.6.1" }, { status: 201 });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    };

    const result = await publishFirefox(
      {
        addonGuid: "{guid}",
        version: "2.6.1",
        firefoxZipPath: extPath,
        firefoxSourceZipPath: srcPath,
        jwtIssuer: "user:1:2",
        jwtSecret: "secret",
        draft: false,
        dryRun: false,
        notes: "See SOURCE-REVIEW.md",
      },
      { fetchImpl, sleep: async () => {}, log: () => {}, pollIntervalMs: 1 },
    );

    expect(result).toEqual({
      status: "submitted",
      version: "2.6.1",
      versionId: 99,
      uploadUuid: "up-1",
    });
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "GET /api/v5/addons/addon/%7Bguid%7D/",
      "POST /api/v5/addons/upload/",
      "GET /api/v5/addons/upload/up-1/",
      "GET /api/v5/addons/upload/up-1/",
      "POST /api/v5/addons/addon/%7Bguid%7D/versions/",
    ]);
  });

  it("uploads, polls, and submits Microsoft Edge packages via Publish API v1.1", async () => {
    const dir = await makeTempDir();
    const edgePath = path.join(dir, "jelly-party-2.6.1-edge.zip");
    await writeFile(edgePath, "edge-bytes");

    let uploadPolls = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = requestUrl(input);
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      expect(headers.get("Authorization")).toBe("ApiKey edge-secret");
      expect(headers.get("X-ClientID")).toBe("edge-client");

      if (url.endsWith("/submissions/draft/package") && method === "POST") {
        return new Response(null, { status: 202, headers: { Location: "op-upload-1" } });
      }
      if (url.endsWith("/submissions/draft/package/operations/op-upload-1")) {
        uploadPolls += 1;
        return Response.json({ status: uploadPolls >= 2 ? "Succeeded" : "InProgress" });
      }
      if (url.endsWith("/submissions") && method === "POST") {
        return new Response(null, { status: 202, headers: { Location: "op-publish-2" } });
      }
      if (url.endsWith("/submissions/operations/op-publish-2")) {
        return Response.json({ status: "Succeeded" });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    };

    const result = await publishEdge(
      {
        productId: "prod-guid",
        clientId: "edge-client",
        apiKey: "edge-secret",
        version: "2.6.1",
        edgeZipPath: edgePath,
        draft: false,
        dryRun: false,
        notes: "Routine update",
      },
      { fetchImpl, sleep: async () => {}, log: () => {}, pollIntervalMs: 1 },
    );

    expect(result).toEqual({
      status: "submitted",
      version: "2.6.1",
      uploadOperationId: "op-upload-1",
      publishOperationId: "op-publish-2",
    });
  });

  it("authenticates, uploads, and publishes Chrome packages via API v2", async () => {
    const dir = await makeTempDir();
    const chromePath = path.join(dir, "jelly-party-2.6.1-chrome.zip");
    await writeFile(chromePath, "chrome-bytes");
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = requestUrl(input);
      const method = init?.method ?? "GET";
      if (url === "https://oauth2.googleapis.com/token" && method === "POST") {
        return Response.json({ access_token: "tok-123" });
      }
      const headers = new Headers(init?.headers);
      expect(headers.get("Authorization")).toBe("Bearer tok-123");

      if (url.endsWith(":fetchStatus") && method === "GET") {
        return Response.json({
          publishedItemRevisionStatus: {
            state: "PUBLISHED",
            distributionChannels: [{ crxVersion: "2.6.0" }],
          },
        });
      }
      if (url.endsWith(":upload") && method === "POST") {
        return Response.json({ crxVersion: "2.6.1", uploadState: "SUCCEEDED" });
      }
      if (url.endsWith(":publish") && method === "POST") {
        return Response.json({ state: "PENDING_REVIEW" });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    };

    const result = await publishChrome(
      {
        publisherId: "pub-1",
        itemId: "aiecbkandfgpphpdilbaaagnampmdgpd",
        serviceAccount: { client_email: "bot@proj.iam.gserviceaccount.com", private_key: pem },
        version: "2.6.1",
        chromeZipPath: chromePath,
        draft: false,
        dryRun: false,
      },
      { fetchImpl, sleep: async () => {}, log: () => {}, pollIntervalMs: 1 },
    );

    expect(result).toEqual({ status: "submitted", version: "2.6.1", state: "PENDING_REVIEW" });
  });
});
