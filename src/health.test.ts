import { expect, it, vi } from "vitest";

// Never connected to: the health check's query is answered here.
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:1/unused";

it("still answers 200 without VATSIM's datafeed, with a header saying since when", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 503 })));
  const { pool } = await import("./db.js");
  const vatsim = await import("./vatsim.js");
  const { buildApp } = await import("./app.js");
  const query = vi.spyOn(pool, "query").mockImplementation((async () => ({ rows: [] })) as never);
  const app = await buildApp();
  const health = () => app.inject({ method: "GET", url: "/health" });

  const working = await health();
  expect(working.json()).toEqual({ status: "ok", database: "ok", vatsim: "ok" });
  expect(working.headers).not.toHaveProperty("x-ozsystems-degraded");

  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5 * 60_000);
  const since = Math.floor(vatsim.vatsimMissingSince()! / 1000);
  const missing = await health();
  expect(missing.statusCode).toBe(200);
  expect(missing.json().vatsim).toBe("unavailable");
  expect(missing.headers["x-ozsystems-degraded"]).toBe(`vatsim-data; since=${since}`);
  now.mockRestore();

  query.mockRejectedValue(new Error("down") as never);
  expect((await health()).statusCode).toBe(503);
  await app.close();
  vi.unstubAllGlobals();
});
