import { test } from "node:test";
import assert from "node:assert/strict";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerOdooReferenceTools } from "../src/tools/odoo-references.ts";
import { ZammadError, type ZammadClient } from "../src/api-client.ts";

interface ToolResult {
  content: { type: string; text: string }[];
  isError?: boolean;
}

interface Call {
  path: string;
  method: string;
  body?: unknown;
  params?: Record<string, unknown>;
}

const sidebar = {
  contact: { id: 1788, name: "AirLoc AG, Stefan Schneider", url: "https://cockpit.example/web#id=1788" },
  company: { id: 357, name: "AirLoc AG", url: "https://cockpit.example/web#id=357" },
  references: [
    { model: "sale.order", id: 72, title: "S00063", type: "Quotation / Order", url: "https://cockpit.example/o/72", attributes: {} },
  ],
  models: [{ model: "project.project", label: "Project" }, { model: "sale.order", label: "Quotation / Order" }],
  timesheet: { enabled: false, chosen_task_id: null },
  odoo_hours: null,
};

async function run(
  tool: string,
  args: Record<string, unknown>,
  fail?: (call: Call) => Error | undefined,
): Promise<{ result: ToolResult; calls: Call[]; data: Record<string, unknown> }> {
  const calls: Call[] = [];
  const client = {
    async request(path: string, opts: { method?: string; body?: unknown; params?: Record<string, unknown> } = {}) {
      const call = { path, method: opts.method ?? "GET", body: opts.body, params: opts.params };
      calls.push(call);
      const error = fail?.(call);
      if (error) throw error;
      return call.method === "GET" ? sidebar : { result: "ok" };
    },
    fqdn: () => "mail.example",
  } as unknown as ZammadClient;

  const handlers: Record<string, (a: Record<string, unknown>) => Promise<ToolResult>> = {};
  const server = {
    tool: (...a: unknown[]) => {
      handlers[a[0] as string] = a[a.length - 1] as (x: Record<string, unknown>) => Promise<ToolResult>;
    },
  } as unknown as McpServer;
  registerOdooReferenceTools(server, client);
  const result = await handlers[tool]!(args);
  return { result, calls, data: JSON.parse(result.content[0]!.text) };
}

test("list returns references, contact and company of the ticket", async () => {
  const { result, calls, data } = await run("zammad_list_odoo_references", { ticket_id: 12478 });
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ["GET /integration/odoo/ticket/12478"]);
  assert.equal(data.ticket_url, "https://mail.example/#ticket/zoom/12478");
  assert.deepEqual(data.references, [
    { model: "sale.order", id: 72, title: "S00063", type: "Quotation / Order", url: "https://cockpit.example/o/72" },
  ]);
  assert.equal((data.company as { name: string }).name, "AirLoc AG");
  assert.deepEqual(data.available_models, ["project.project", "sale.order"]);
  assert.equal(data.timesheet_sync, false);
});

test("add posts model and id, then reads the sidebar again", async () => {
  const { result, calls, data } = await run("zammad_add_odoo_reference", {
    ticket_id: 12478, model: "project.project", id: 116,
  });
  assert.equal(result.isError, undefined);
  assert.equal(calls[0]?.method, "POST");
  assert.equal(calls[0]?.path, "/integration/odoo/ticket/12478/references");
  assert.deepEqual(calls[0]?.body, { model: "project.project", id: 116 });
  assert.equal(calls[1]?.method, "GET");
  assert.equal(data.ok, true);
});

test("add accepts an Odoo URL instead of model and id", async () => {
  const url = "https://cockpit.example/odoo/project/116";
  const { calls } = await run("zammad_add_odoo_reference", { ticket_id: 12478, url });
  assert.deepEqual(calls[0]?.body, { url });
});

test("add without model + id or url is refused before any request", async () => {
  const { result, calls } = await run("zammad_add_odoo_reference", { ticket_id: 12478, model: "sale.order" });
  assert.equal(result.isError, true);
  assert.equal(calls.length, 0);
});

test("remove sends model and id as query parameters", async () => {
  const { result, calls } = await run("zammad_remove_odoo_reference", {
    ticket_id: 12478, model: "sale.order", id: 72,
  });
  assert.equal(result.isError, undefined);
  assert.equal(calls[0]?.method, "DELETE");
  assert.equal(calls[0]?.path, "/integration/odoo/ticket/12478/references");
  assert.deepEqual(calls[0]?.params, { model: "sale.order", id: 72 });
});

test("a 404 on the package routes explains the likely causes", async () => {
  const { result, data } = await run("zammad_list_odoo_references", { ticket_id: 1 }, (call) =>
    new ZammadError(404, '{"error":"This page doesn\'t exist."}', call.path));
  assert.equal(result.isError, true);
  assert.match(String(data.error), /Odoo package is not installed/);
  assert.match(String(data.error), /\/api\/v1 exactly once/);
});

test("a 422 from the package is passed through", async () => {
  const { result, data } = await run("zammad_add_odoo_reference", { ticket_id: 1, model: "sale.order", id: 9 }, (call) =>
    call.method === "POST" ? new ZammadError(422, '{"error":"The Odoo record could not be found."}', call.path) : undefined);
  assert.equal(result.isError, true);
  assert.match(String(data.error), /422.*could not be found/);
});
