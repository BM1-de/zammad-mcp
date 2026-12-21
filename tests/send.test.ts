import { test } from "node:test";
import assert from "node:assert/strict";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { maySend, recipientIssues, registerSendTools } from "../src/tools/send.ts";
import type { ZammadClient } from "../src/api-client.ts";
import type { ServerConfig } from "../src/config.ts";

interface ToolResult {
  content: { type: string; text: string }[];
  isError?: boolean;
}

interface Call {
  path: string;
  method: string;
  body?: Record<string, unknown>;
}

const config: ServerConfig = {
  zammadUrl: "https://mail.example/api/v1/",
  zammadHttpToken: "test",
  selfEmails: ["support@example.org"],
  bannedNamePatterns: [],
  requiredGreeting: "",
  defaultQuoteLocale: "de",
  defaultQuoteHistory: "trim",
  signAs: "",
  sendUsers: ["chef@example.org"],
};

function draftResponse(overrides: Record<string, unknown> = {}, updatedAt = "2026-11-27T08:00:00.000Z") {
  return {
    shared_draft_id: 820,
    assets: {
      TicketSharedDraftZoom: {
        "820": {
          updated_at: updatedAt,
          new_article: {
            body: "<div>Guten Tag,</div><div>Viele Grüße</div>",
            type: "email",
            content_type: "text/html",
            from: "Chef <support@example.net>",
            to: "kunde@example.com",
            cc: "",
            subject: "Anfrage",
            in_reply_to: "<abc@example.com>",
            subtype: "reply",
            ...overrides,
          },
        },
      },
    },
  };
}

// Runs a send tool against canned responses; records every request, sends nothing.
async function run(
  tool: "zammad_send_shared_draft" | "zammad_send_reply",
  args: Record<string, unknown>,
  responses: Record<string, unknown> = {},
  me: Record<string, unknown> = { login: "chef@example.org", email: "chef@example.org" },
): Promise<{ result: ToolResult; calls: Call[]; data: Record<string, unknown> }> {
  const all: Record<string, unknown> = {
    "/users/me": me,
    "/email_addresses": [{ email: "support@example.net" }],
    "/tickets/42/shared_draft": draftResponse(),
    "POST /tickets/42/shared_draft/import_attachments": { attachments: [{ id: 1 }] },
    "PUT /tickets/42": { id: 42 },
    "/ticket_articles/by_ticket/42": [{ id: 99, sender: "Agent", type: "email", internal: false }],
    ...responses,
  };
  const calls: Call[] = [];
  let draftGone = false;
  const client = {
    async request(path: string, opts: { method?: string; body?: Record<string, unknown> } = {}) {
      const method = opts.method ?? "GET";
      calls.push({ path, method, body: opts.body });
      if (method === "PUT" && path === "/tickets/42") draftGone = true;
      if (method === "GET" && path === "/tickets/42/shared_draft" && draftGone) return { shared_draft_id: null };
      const key = method === "GET" ? path : `${method} ${path}`;
      if (!(key in all)) throw new Error(`No mock response for: ${key}`);
      return all[key];
    },
    fqdn: () => "mail.example",
  } as unknown as ZammadClient;

  const handlers: Record<string, (a: Record<string, unknown>) => Promise<ToolResult>> = {};
  const server = {
    tool: (...a: unknown[]) => {
      handlers[a[0] as string] = a[a.length - 1] as (x: Record<string, unknown>) => Promise<ToolResult>;
    },
  } as unknown as McpServer;
  registerSendTools(server, client, config);
  const result = await handlers[tool]!({ ticket_id: 42, extra_cc: [], discard_draft: false, ...args });
  return { result, calls, data: JSON.parse(result.content[0]!.text) };
}

const puts = (calls: Call[]) => calls.filter((c) => c.method === "PUT");

test("maySend is true only for a token owner listed in ZAMMAD_SEND_USERS", async () => {
  const client = (login: string) =>
    ({ request: async () => ({ login, email: login }) }) as unknown as ZammadClient;
  assert.equal(await maySend(client("chef@example.org"), config), true);
  assert.equal(await maySend(client("kollege@example.org"), config), false);
  assert.equal(await maySend(client("chef@example.org"), { ...config, sendUsers: [] }), false);
});

test("send_shared_draft sends the draft as it is and lets Zammad remove it in the same request", async () => {
  const { result, calls, data } = await run("zammad_send_shared_draft", { state: "closed" });
  assert.equal(result.isError, undefined);
  const [put] = puts(calls);
  assert.equal(put?.path, "/tickets/42");
  assert.equal(put?.body?.state, "closed");
  const article = put?.body?.article as Record<string, unknown>;
  assert.equal(article.to, "kunde@example.com");
  assert.equal(article.body, "<div>Guten Tag,</div><div>Viele Grüße</div>");
  assert.equal(article.internal, false);
  assert.equal(article.shared_draft_id, 820);
  const imported = calls.find((c) => c.path.endsWith("/import_attachments"));
  assert.equal(article.form_id, imported?.body?.form_id);
  assert.equal(data.article_id, 99);
  assert.equal(data.attachments, 1);
  assert.equal(data.draft_removed, true);
});

test("send_shared_draft without state leaves the ticket state alone", async () => {
  const { calls } = await run("zammad_send_shared_draft", {});
  assert.equal("state" in (puts(calls)[0]?.body ?? {}), false);
});

test("send_shared_draft refuses a draft that changed since it was approved", async () => {
  const { result, calls, data } = await run("zammad_send_shared_draft", { expected_updated_at: "2026-11-26T00:00:00.000Z" });
  assert.equal(result.isError, true);
  assert.equal(data.error, "DRAFT_CHANGED");
  assert.equal(puts(calls).length, 0);
});

test("send_shared_draft refuses a draft addressed to one of our own addresses", async () => {
  const { data, calls } = await run("zammad_send_shared_draft", {}, {
    "/tickets/42/shared_draft": draftResponse({ to: "support@example.net" }),
  });
  assert.equal(data.error, "NOT_SENDABLE");
  assert.match(String(data.issues), /OWN_ADDRESS/);
  assert.equal(puts(calls).length, 0);
});

test("send_shared_draft reports a ticket without draft", async () => {
  const { data } = await run("zammad_send_shared_draft", {}, { "/tickets/42/shared_draft": { shared_draft_id: null } });
  assert.equal(data.error, "NO_DRAFT");
});

test("a pending state without pending_time is refused before anything is sent", async () => {
  const { data, calls } = await run("zammad_send_shared_draft", { state: "pending reminder" });
  assert.match(String(data.issues), /PENDING_TIME_MISSING/);
  assert.equal(puts(calls).length, 0);
});

test("a token owner not in ZAMMAD_SEND_USERS cannot send", async () => {
  const { data, calls } = await run("zammad_send_shared_draft", {}, {}, { login: "kollege@example.org" });
  assert.equal(data.error, "NOT_ALLOWED");
  assert.equal(puts(calls).length, 0);
});

test("send_reply refuses while the ticket has a shared draft", async () => {
  const { data, calls } = await run("zammad_send_reply", { reply_html: "<div><div>Hallo,</div><div>Viele Grüße</div></div>" });
  assert.equal(data.error, "DRAFT_EXISTS");
  assert.equal(puts(calls).length, 0);
});

test("send_reply rejects reply_html that breaks the draft rules", async () => {
  const { data, calls } = await run("zammad_send_reply", { reply_html: "<p>Hallo</p>" });
  assert.equal(data.error, "INVALID_REPLY_HTML");
  assert.equal(calls.length, 1); // only the permission check
});

test("recipientIssues flags missing and own addresses", () => {
  const own = new Set(["support@example.org"]);
  assert.match(recipientIssues("", "", own).join(), /NO_RECIPIENT/);
  assert.match(recipientIssues("kunde@example.com", "support@example.org", own).join(), /OWN_ADDRESS/);
  assert.deepEqual(recipientIssues("kunde@example.com", "kollege@example.com", own), []);
});
