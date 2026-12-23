// Run from the repo root with node scripts/test_steadfast_worker.mjs.
// Real workerd and temporary local D1. All outbound requests hit this fixture.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildSync } from "esbuild";
import { Miniflare, Response, convertV4MiniflareOptions } from "miniflare";

const script = buildSync({
  stdin: {
    contents: `import { handle, verifySteadfast, checkSteadfastInvoice } from "./server/integrations/send-to-courier";
      export default { fetch(req, env) {
        const path = new URL(req.url).pathname;
        return (path === "/verify" ? verifySteadfast : path === "/status" ? checkSteadfastInvoice : handle)(req, env);
      }};`,
    resolveDir: process.cwd(),
  },
  bundle: true, format: "esm", write: false,
}).outputFiles[0].text;

const calls = [];
const mf = new Miniflare(convertV4MiniflareOptions({
  workers: [{
    name: "courier-test", modules: true, script, compatibilityDate: "2026-01-01", d1Databases: ["DB"],
    outboundService: async req => {
      const url = new URL(req.url);
      assert.equal(url.origin, "https://portal.packzy.com");
      calls.push(req.method + " " + url.pathname);
      if (url.pathname.endsWith("/get_balance")) return Response.json({ status: 200, current_balance: 0 });
      if (url.pathname.endsWith("/status_by_cid/123")) return Response.json({ status: 200, delivery_status: "in_review" });
      assert.equal((await req.json()).invoice, "12345678");
      return Response.json({ status: 200, consignment: { consignment_id: 123, tracking_code: "MOCK" } });
    },
  }],
}));

try {
  const db = await mf.getD1Database("DB");
  const ddl = readFileSync("cloudflare/schema.sql", "utf8");
  for (const name of ["orders", "order_logs", "site_settings", "request_limits"]) {
    const sql = ddl.match(new RegExp('CREATE TABLE "?' + name + '"? [^;]+;'));
    assert.ok(sql, name);
    await db.prepare(sql[0]).run();
  }
  const orderId = "12345678-0000-4000-8000-000000000000";
  await db.prepare("INSERT INTO orders(id,customer_name,customer_address,customer_city,customer_phone,total_amount) VALUES(?,'Test','test','test','01700000000',780)").bind(orderId).run();
  await db.prepare("INSERT INTO site_settings(setting_key,setting_value) VALUES('steadfast_api_key','fixture'),('steadfast_secret_key','fixture')").run();
  async function post(path) {
    const res = await mf.dispatchFetch("http://localhost/" + path, {
      method: "POST", body: JSON.stringify({ orderId, courier: "steadfast" }),
    });
    assert.equal(res.status, 200);
    return res.json();
  }
  assert.equal((await post("send")).trackingCode, "MOCK");
  assert.equal((await post("send")).consignmentId, "123");
  assert.equal((await post("verify")).success, true);
  assert.match((await post("status")).message, /in_review/);
  assert.deepEqual(calls, ["POST /api/v1/create_order", "GET /api/v1/get_balance", "GET /api/v1/status_by_cid/123"]);
  assert.equal(await db.prepare("SELECT status FROM orders").first("status"), "shipped");
  assert.equal(await db.prepare("SELECT count(*) AS n FROM order_logs WHERE action='courier_sent'").first("n"), 1);
  console.log("workerd: dispatch, replay, D1 persistence, credentials check and status passed");
} finally {
  await mf.dispose();
}
