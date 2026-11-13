import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { generatePasswordSecrets } from "../server/auth.mjs";
import { createLocalDatabase } from "../server/local-database.mjs";

test("Sites build serves the full frontend and rejects anonymous private API access", async () => {
  execFileSync(process.execPath, ["scripts/build-sites.mjs"], { cwd: new URL("..", import.meta.url), stdio: "pipe" });
  const { default: app } = await import("../dist/server/index.js?test-build");
  const database = createLocalDatabase();
  const environment = { DB: database, ...await generatePasswordSecrets("build-check-password") };
  const loginRequest = new Request("https://investment.example/login", { method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://investment.example" },
    body: "password=build-check-password" });
  const login = await app.fetch(loginRequest, environment);
  assert.equal(login.status, 303);
  const headers = { Cookie: login.headers.get("set-cookie").split(";")[0] };
  const authorized = (path) => app.fetch(new Request(`https://investment.example${path}`, { headers }), environment);
  // Workers do not supply a browser/Node file URL through import.meta.url.
  // Loading shared parsers must not eagerly resolve browser snapshot paths.
  execFileSync(process.execPath, ["--experimental-vm-modules", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    import { createContext, SourceTextModule } from "node:vm";
    import { gzipSync, gunzipSync } from "node:zlib";
    import { generatePasswordSecrets } from "./server/auth.mjs";
    import { createLocalDatabase } from "./server/local-database.mjs";
    // Model Workers' documented automatic Content-Encoding behavior.
    class WorkersResponse extends Response {
      constructor(body, init) {
        const compressed = body != null && new Headers(init?.headers).get("content-encoding") === "gzip"
          && init?.encodeBody !== "manual";
        super(compressed ? gzipSync(body) : body, init);
      }
    }
    const context = createContext({ URL, URLSearchParams, Request, Response: WorkersResponse, Headers,
      TextEncoder, TextDecoder, AbortController,
      fetch() { throw new Error("Runtime fetch is not ready before the request"); }, atob, btoa, crypto,
      setTimeout, clearTimeout });
    const worker = new SourceTextModule(readFileSync("dist/server/index.js", "utf8"), { context });
    await worker.link(() => { throw new Error("The Worker must be self-contained"); });
    await worker.evaluate();
    const response = await worker.namespace.default.fetch(new Request("https://investment.example/api/health"));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).cloud, true);
    const database = createLocalDatabase();
    const environment = { DB: database, ...await generatePasswordSecrets("vm-check-password") };
    const login = await worker.namespace.default.fetch(new Request("https://investment.example/login", { method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://investment.example" }, body: "password=vm-check-password" }), environment);
    assert.equal(login.status, 303);
    const page = await worker.namespace.default.fetch(new Request("https://investment.example/", {
      headers: { Cookie: login.headers.get("set-cookie").split(";")[0] }
    }), environment);
    const html = gunzipSync(Buffer.from(await page.arrayBuffer())).toString();
    assert.match(html, /data-cloud-mode="sites"/);
    // The hosting runtime supplies its outbound fetch when requests run. It
    // must keep its global receiver rather than be captured as a bare callback.
    let providerCalls = 0;
    function runtimeFetch(url, init) {
      assert.equal(this?.fetch, runtimeFetch);
      assert.equal(Object.hasOwn(init, "credentials"), false, "Workers do not support browser credential options");
      if (init.redirect === "error") throw new TypeError("Invalid redirect value: error");
      assert.equal(url, "https://api.frankfurter.dev/v2/providers/ecb/rate/usd/eur");
      providerCalls++;
      return Promise.resolve(Response.json({ base: "USD", quote: "EUR", rate: 0.9,
        date: new Date().toISOString().slice(0, 10) }));
    }
    context.fetch = runtimeFetch;
    const rate = await worker.namespace.default.fetch(new Request("https://investment.example/api/exchange-rate", {
      headers: { Cookie: login.headers.get("set-cookie").split(";")[0] }
    }), environment);
    assert.equal(rate.status, 200);
    assert.equal((await rate.json()).rate, 0.9);
    assert.equal(providerCalls, 1);
    database.close();
  `], { cwd: new URL("..", import.meta.url), stdio: "pipe" });
  const page = await authorized("/");
  assert.equal(page.status, 200);
  const html = gunzipSync(Buffer.from(await page.arrayBuffer())).toString();
  assert.match(html, /data-cloud-mode="sites"/);
  assert.match(html, /cloudStorageStatus/);
  assert.match(html, /rel="icon" type="image\/svg\+xml" href="favicon\.svg/);
  const icon = await app.fetch(new Request("https://investment.example/favicon.svg"), environment);
  assert.equal(icon.status, 200);
  assert.match(icon.headers.get("content-type"), /^image\/svg\+xml/);
  assert.match(await icon.text(), /<svg[^>]+viewBox="0 0 32 32"/);
  const iconHead = await app.fetch(new Request("https://investment.example/favicon.svg", { method: "HEAD" }), environment);
  assert.equal(iconHead.status, 200);
  assert.equal(iconHead.body, null);
  const startup = await authorized("/app.js");
  assert.equal(startup.status, 200);
  assert.match(gunzipSync(Buffer.from(await startup.arrayBuffer())).toString(), /initializeCloudSync/);
  const anonymous = await app.fetch(new Request("https://investment.example/api/portfolio"), environment);
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.headers.get("cache-control"), /private, no-store/);
  for (const path of ["server/worker.mjs", ".openai/hosting.json", "package.json", ".env", "dev-server.mjs"]) {
    assert.equal((await authorized(`/${path}`)).status, 404);
  }
  const unavailable = await app.fetch(new Request("https://investment.example/"), { INVESTMENT_AUTH_MODE: "chatgpt" });
  assert.equal(unavailable.status, 503, "The hosted bundle cannot bypass password mode without secrets");
  const packed = JSON.parse(await readFile(new URL("../dist/.openai/hosting.json", import.meta.url), "utf8"));
  assert.equal(packed.d1, "DB");
  assert.equal(packed.static, undefined);
  assert.deepEqual(packed.capabilities, ["mcp"]);
  // Exercise the published bundle, not only source modules. The MCP identity
  // must reach the same password workspace without unlocking website APIs.
  const mcp = (method, params, identity = {}) => app.fetch(new Request("https://investment.example/mcp", {
    method: "POST", headers: { "Content-Type": "application/json", ...identity },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }), { ...environment, INVESTMENT_MCP_OWNER_EMAIL: "build-owner@example.com" });
  const listed = await (await mcp("tools/list", {})).json();
  assert(listed.result.tools.length >= 11);
  assert(listed.result.tools.some(tool=>tool.name==='get_stock_analysis'));
  assert(listed.result.tools.filter(tool => !['record_stock_sale','add_watchlist_ticker','remove_watchlist_ticker',"add_cash_deposit", "reverse_cash_deposit", "record_stock_purchase"].includes(tool.name)).every(tool => tool.annotations.readOnlyHint));
  assert.equal((await mcp("tools/call", { name: "get_watchlists", arguments: {} })).status, 401);
  const owner = { "oai-authenticated-user-id": "build-owner-id", "oai-authenticated-user-email": "build-owner@example.com" };
  const mapping = await database.prepare("SELECT user_id FROM password_workspace WHERE workspace_key = ?").bind("personal").first();
  await database.prepare("INSERT INTO watchlists (user_id, tickers, revision, updated_at) VALUES (?, ?, ?, ?)")
    .bind(mapping.user_id, '["MSFT"]', 3, "2026-10-01T00:00:00.000Z").run();
  const savedWatchlist = await (await mcp("tools/call", { name: "get_watchlists", arguments: {} }, owner)).json();
  assert.deepEqual(savedWatchlist.result.structuredContent.watchlists[0].tickers, ["MSFT"]);
  assert.equal(savedWatchlist.result.structuredContent.revision, 3);
  assert.equal(savedWatchlist.result.structuredContent.latestSuccessfulUpdateAt, "2026-10-01T00:00:00.000Z");
  assert.equal((await app.fetch(new Request("https://investment.example/api/portfolio", { headers: owner }), environment)).status, 401);
  database.close();
});
