import { test } from "node:test";
import assert from "node:assert/strict";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerSharedDraftTools } from "../src/tools/shared-drafts.ts";
import type { ZammadClient } from "../src/api-client.ts";
import type { ServerConfig } from "../src/config.ts";

interface ToolResult {
  content: { type: string; text: string }[];
  isError?: boolean;
}

interface DraftPayload {
  new_article: { to: string; cc: string; subject: string; subtype: string; body: string };
}

const config: ServerConfig = {
  zammadUrl: "https://mail.example/api/v1/",
  zammadHttpToken: "test",
  selfEmails: ["support@bm1.de", "baumgaertner@bm1.de"],
  bannedNamePatterns: [],
  requiredGreeting: "",
  defaultQuoteLocale: "de",
  defaultQuoteHistory: "trim",
  signAs: "",
  sendUsers: [],
};

// Runs zammad_create_shared_draft against canned responses and captures the PUT
// payload instead of sending it — no request leaves the process.
async function createDraft(
  headers: { to?: string; cc?: string },
  extraCc: string[] = [],
  opts: { args?: Record<string, unknown>; responses?: Record<string, unknown> } = {},
): Promise<{ result: ToolResult; payload?: DraftPayload }> {
  const responses: Record<string, unknown> = {
    "/ticket_articles/by_ticket/42": [
      {
        id: 7,
        sender: "Customer",
        type: "email",
        from: '"Schulz, Max" <max.schulz@klinikum.example>',
        to: '"BM1 • Support" <support@bm1.de>',
        subject: "AW: Anfrage",
        message_id: "<abc@klinikum.example>",
        created_at: "2026-06-24T06:45:49.098Z",
        ...headers,
      },
    ],
    "/ticket_articles/7": { body: "<div>Bitte prüfen.</div>" },
    "/users/me": { firstname: "Test", lastname: "Agent" },
    "/users/me?expand=true": { firstname: "Test", lastname: "Agent" },
    "/tickets/42": { group_id: 3 },
    "/tickets/42?expand=true": { id: 42, group_id: 3 },
    "/groups/3": { name: "Digital", email_address_id: 5 },
    "/email_addresses/5": { email: "support@bm1.de" },
    "/signatures/1": { body: "<div>#{user.firstname} #{user.lastname}</div>" },
    ...opts.responses,
  };

  let payload: DraftPayload | undefined;
  const client = {
    async request(
      path: string,
      opts: { method?: string; body?: unknown; params?: Record<string, unknown> } = {},
    ) {
      if (opts.method === "PUT") {
        payload = opts.body as DraftPayload;
        return { id: 1 };
      }
      const qs = new URLSearchParams(
        Object.entries(opts.params ?? {}).map(([k, v]) => [k, String(v)]),
      ).toString();
      const key = qs ? `${path}?${qs}` : path;
      if (!(key in responses)) throw new Error(`No mock response for: ${key}`);
      return responses[key];
    },
    fqdn: () => "mail.example",
  } as unknown as ZammadClient;

  let handler: ((args: Record<string, unknown>) => Promise<ToolResult>) | undefined;
  const server = {
    tool: (...args: unknown[]) => {
      handler = args[args.length - 1] as typeof handler;
    },
  } as unknown as McpServer;
  registerSharedDraftTools(server, client, config);

  const result = await handler!({
    ticket_id: 42,
    reply_html: "<div><div>Hallo Herr Schulz,</div><div><br></div><div>erledigt.</div></div>",
    signature_id: 1,
    extra_cc: extraCc,
    ...opts.args,
  });
  return { result, payload };
}

test("shared draft writes CC as bare addresses (display name with a comma), drops self and duplicate extra_cc", async () => {
  const { result, payload } = await createDraft(
    {
      cc:
        '"Mustermann, Erika" <Erika.Mustermann@klinikum.example>, "BM1 • Support" <support@bm1.de>, ' +
        "Max Muster <max.muster@klinikum.example>",
    },
    ["erika.mustermann@klinikum.example", "neu@klinikum.example"],
  );
  assert.equal(result.isError, undefined, result.content[0]?.text);
  assert.equal(payload?.new_article.to, "max.schulz@klinikum.example");
  assert.equal(
    payload?.new_article.cc,
    "Erika.Mustermann@klinikum.example, max.muster@klinikum.example, neu@klinikum.example",
  );
});

test("shared draft moves the other To recipients into CC, without self and the sender", async () => {
  const { result, payload } = await createDraft({
    to:
      '"BM1 • Support" <support@bm1.de>, "Schulz, Max" <max.schulz@klinikum.example>, ' +
      "Kollegin Beispiel <kollegin@klinikum.example>",
    cc: '"Mustermann, Erika" <Erika.Mustermann@klinikum.example>',
  });
  assert.equal(result.isError, undefined, result.content[0]?.text);
  assert.equal(payload?.new_article.to, "max.schulz@klinikum.example");
  assert.equal(payload?.new_article.cc, "kollegin@klinikum.example, Erika.Mustermann@klinikum.example");
});

test("shared draft is a reply: plain subject, subtype reply (Zammad adds its reply prefix when sending)", async () => {
  const { result, payload } = await createDraft({});
  assert.equal(result.isError, undefined, result.content[0]?.text);
  assert.equal(payload?.new_article.subject, "Anfrage");
  assert.equal(payload?.new_article.subtype, "reply");
});

const ratingStarGroup = {
  "/groups/3": { name: "RatingStar", email_address_id: 9, signature_id: 6 },
  "/email_addresses/9": { email: "support@ratingstar.de" },
  "/signatures/6": { body: "<div>RatingStar Support</div>" },
};

test("without signature_id the draft uses the signature of the ticket's group", async () => {
  const { result, payload } = await createDraft({}, [], {
    args: { signature_id: undefined },
    responses: ratingStarGroup,
  });
  assert.equal(result.isError, undefined, result.content[0]?.text);
  assert.match(payload!.new_article.body, /data-signature-id="6"/);
  assert.match(payload!.new_article.body, /RatingStar Support/);
  assert.equal(JSON.parse(result.content[0]!.text).signature_id, 6);
});

test("an explicit signature_id overrides the group signature", async () => {
  const { payload } = await createDraft({}, [], { args: { signature_id: 1 }, responses: ratingStarGroup });
  assert.match(payload!.new_article.body, /data-signature-id="1"/);
});

test("the group's own address is dropped from CC even when it is not in ZAMMAD_SELF_EMAILS", async () => {
  const { payload } = await createDraft(
    { to: "support@ratingstar.de", cc: "kollegin@klinikum.example" },
    [],
    { responses: ratingStarGroup },
  );
  assert.equal(payload?.new_article.cc, "kollegin@klinikum.example");
});

test("every Zammad sender address from /email_addresses is dropped from CC", async () => {
  const { payload } = await createDraft(
    { cc: "digital@bm1.de, kollegin@klinikum.example" },
    [],
    { responses: { "/email_addresses": [{ email: "digital@bm1.de" }, { email: "support@bm1.de" }] } },
  );
  assert.equal(payload?.new_article.cc, "kollegin@klinikum.example");
});

test("keep_existing leaves an existing shared draft untouched", async () => {
  const { result, payload } = await createDraft({}, [], {
    args: { keep_existing: true },
    responses: { "/tickets/42/shared_draft": { shared_draft_id: 730, assets: {} } },
  });
  assert.equal(result.isError, true);
  assert.equal(JSON.parse(result.content[0]!.text).error, "DRAFT_EXISTS");
  assert.equal(payload, undefined);
});

test("keep_existing writes the draft when the ticket has none", async () => {
  const { result, payload } = await createDraft({}, [], {
    args: { keep_existing: true },
    responses: { "/tickets/42/shared_draft": { shared_draft_id: null, assets: null } },
  });
  assert.equal(result.isError, undefined, result.content[0]?.text);
  assert.ok(payload);
});

test("sign_as renders signature and From name for that agent instead of the token owner", async () => {
  const { result, payload } = await createDraft({}, [], {
    args: { sign_as: "baumgaertner@bm1.de" },
    responses: {
      "/users/search?query=baumgaertner%40bm1.de&limit=10": [
        { id: 3, login: "baumgaertner@bm1.de", email: "baumgaertner@bm1.de", firstname: "Phillip", lastname: "Baumgärtner" },
      ],
      "/users/3?expand=true": { id: 3, firstname: "Phillip", lastname: "Baumgärtner" },
    },
  });
  assert.equal(result.isError, undefined, result.content[0]?.text);
  assert.match(payload!.new_article.body, /Phillip Baumgärtner/);
  assert.doesNotMatch(payload!.new_article.body, /Test Agent/);
  assert.equal(JSON.parse(result.content[0]!.text).from, "Phillip Baumgärtner <support@bm1.de>");
});

test("sign_as with an unknown agent fails instead of signing as the token owner", async () => {
  const { result, payload } = await createDraft({}, [], {
    args: { sign_as: "niemand@bm1.de" },
    responses: { "/users/search?query=niemand%40bm1.de&limit=10": [] },
  });
  assert.equal(result.isError, true);
  assert.equal(payload, undefined);
});

test("a web-form article without an address replies to the ticket customer's e-mail", async () => {
  const { result, payload } = await createDraft({ from: "Max Schulz" } as { to?: string }, [], {
    responses: {
      "/tickets/42": { group_id: 3, customer_id: 77 },
      "/users/77": { email: "max.schulz@klinikum.example" },
    },
  });
  assert.equal(result.isError, undefined, result.content[0]?.text);
  assert.equal(payload?.new_article.to, "max.schulz@klinikum.example");
});

test("a newer internal note is never the reply target: the web-form customer article is quoted", async () => {
  const { result, payload } = await createDraft({ type: "web", from: "Max Schulz" } as { to?: string }, [], {
    responses: {
      "/ticket_articles/by_ticket/42": [
        { id: 7, sender: "Customer", type: "web", internal: false, from: "Max Schulz", subject: "Anfrage",
          created_at: "2026-11-11T16:31:00Z" },
        { id: 8, sender: "Agent", type: "note", internal: true, from: "Test Agent",
          created_at: "2026-11-11T16:31:17Z" },
      ],
      "/ticket_articles/8": { body: "<div>INTERN: nicht an den Kunden</div>" },
      "/tickets/42": { group_id: 3, customer_id: 77 },
      "/users/77": { email: "max.schulz@klinikum.example" },
    },
  });
  assert.equal(result.isError, undefined, result.content[0]?.text);
  assert.equal(payload?.new_article.to, "max.schulz@klinikum.example");
  assert.match(payload!.new_article.body, /Bitte prüfen/);
  assert.doesNotMatch(payload!.new_article.body, /INTERN/);
});

test("a ticket with only internal notes fails instead of quoting a note", async () => {
  const { result } = await createDraft({}, [], {
    responses: {
      "/ticket_articles/by_ticket/42": [
        { id: 8, sender: "Agent", type: "note", internal: true, from: "Test Agent" },
      ],
    },
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0]!.text, /only internal notes/);
});
