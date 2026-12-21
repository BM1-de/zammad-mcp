import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ZammadClient, ZammadError } from "../api-client.ts";
import type { ServerConfig } from "../config.ts";
import { parseAddressList } from "../lib/compose.ts";
import { buildReplyArticle, hasSharedDraft, replyHtmlIssues } from "./shared-drafts.ts";

interface DraftArticle {
  body?: string;
  type?: string;
  type_id?: number;
  sender_id?: number;
  content_type?: string;
  from?: string;
  to?: string;
  cc?: string;
  subject?: string;
  in_reply_to?: string;
  subtype?: string;
}

interface SharedDraftResponse {
  shared_draft_id?: number | null;
  assets?: {
    TicketSharedDraftZoom?: Record<string, { updated_at?: string; new_article?: DraftArticle }>;
  };
}

interface SentArticle {
  id: number;
  sender?: string;
  type?: string;
  internal?: boolean;
  to?: string;
  cc?: string;
  subject?: string;
}

/** True when the token owner's login or e-mail is listed in ZAMMAD_SEND_USERS. */
export async function maySend(client: ZammadClient, config: ServerConfig): Promise<boolean> {
  if (config.sendUsers.length === 0) return false;
  const me = await client.request<{ login?: string; email?: string }>("/users/me");
  const allowed = new Set(config.sendUsers.map((u) => u.toLowerCase()));
  return [me.login, me.email].some((v) => !!v && allowed.has(v.toLowerCase()));
}

/** Zammad's own sender addresses plus ZAMMAD_SELF_EMAILS, lower-cased. */
async function ownAddresses(client: ZammadClient, config: ServerConfig): Promise<Set<string>> {
  const own = new Set(config.selfEmails.map((e) => e.toLowerCase()));
  try {
    const all = await client.request<{ email?: string }[]>("/email_addresses");
    for (const a of all) if (a.email) own.add(a.email.toLowerCase());
  } catch {
    // the index needs admin rights on some tokens; ZAMMAD_SELF_EMAILS still applies
  }
  return own;
}

/** Problems with the recipients of an outgoing e-mail (empty = fine to send). */
export function recipientIssues(to: string | undefined, cc: string | undefined, own: Set<string>): string[] {
  const issues: string[] = [];
  const toList = parseAddressList(to ?? "");
  if (toList.length === 0) issues.push("NO_RECIPIENT: the e-mail has no To address.");
  for (const a of [...toList, ...parseAddressList(cc ?? "")]) {
    if (!a.email.includes("@")) issues.push(`INVALID_RECIPIENT: "${a.email}" is not an e-mail address.`);
    else if (own.has(a.email.toLowerCase())) {
      issues.push(`OWN_ADDRESS: ${a.email} is one of our own addresses; the reply would go to ourselves.`);
    }
  }
  return issues;
}

function stateIssues(state: string | undefined, pendingTime: string | undefined): string[] {
  if (state?.toLowerCase().startsWith("pending") && !pendingTime) {
    return [`PENDING_TIME_MISSING: state "${state}" needs pending_time.`];
  }
  return [];
}

function ticketChanges(state: string | undefined, pendingTime: string | undefined) {
  return {
    ...(state ? { state } : {}),
    ...(pendingTime ? { pending_time: pendingTime } : {}),
  };
}

/** The e-mail article Zammad created last, i.e. the one just sent. */
async function lastSentArticle(client: ZammadClient, ticketId: number): Promise<SentArticle | undefined> {
  const articles = await client.request<SentArticle[]>(`/ticket_articles/by_ticket/${ticketId}`);
  return articles.filter((a) => a.sender === "Agent" && a.type === "email" && !a.internal).at(-1);
}

function result(data: Record<string, unknown>, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function errorText(err: unknown): string {
  if (err instanceof ZammadError) return `Zammad API error (${err.status}) on ${err.path}: ${err.bodyText}`;
  return err instanceof Error ? err.message : String(err);
}

const stateSchema = z.string().optional().describe(
  "Ticket state after sending, by name (e.g. \"closed\", \"open\", \"pending reminder\"). " +
  "When omitted, the state stays as it is.",
);
const pendingTimeSchema = z.string().optional().describe(
  "ISO 8601 date-time for pending states (required with \"pending …\").",
);

export function registerSendTools(server: McpServer, client: ZammadClient, config: ServerConfig) {
  server.tool(
    "zammad_send_shared_draft",
    [
      "Send the shared draft of a ticket as an e-mail, exactly as it stands in Zammad (body, recipients,",
      "subject, attachments). Zammad removes the draft in the same step, as when sending from its reply form.",
      "Sends a real e-mail to the customer: call only after the user explicitly approved sending this draft.",
      "Refuses when there is no draft, the draft is not an e-mail, a recipient is one of our own addresses,",
      "or the draft changed since expected_updated_at.",
    ].join(" "),
    {
      ticket_id: z.number().int().positive().describe("Zammad ticket ID (numeric, from URL: /#ticket/zoom/<id>)."),
      expected_updated_at: z.string().optional().describe(
        "updated_at of the draft the user approved (from GET /tickets/<id>/shared_draft or a previous " +
        "refusal). If the draft changed since, nothing is sent and DRAFT_CHANGED is returned.",
      ),
      state: stateSchema,
      pending_time: pendingTimeSchema,
    },
    async ({ ticket_id, expected_updated_at, state, pending_time }) => {
      try {
        if (!(await maySend(client, config))) {
          return result({ ok: false, error: "NOT_ALLOWED", message: "This token may not send e-mails." }, true);
        }
        const resp = await client.request<SharedDraftResponse>(`/tickets/${ticket_id}/shared_draft`);
        const draftId = resp.shared_draft_id;
        const draft = draftId != null ? resp.assets?.TicketSharedDraftZoom?.[String(draftId)] : undefined;
        const article = draft?.new_article;
        if (draftId == null || !article) {
          return result({ ok: false, error: "NO_DRAFT", message: `Ticket ${ticket_id} has no shared draft.` }, true);
        }
        if (expected_updated_at && draft?.updated_at !== expected_updated_at) {
          return result({
            ok: false,
            error: "DRAFT_CHANGED",
            message: "The draft changed since it was approved; nothing was sent. Show it to the user again.",
            updated_at: draft?.updated_at ?? null,
          }, true);
        }
        const issues = [
          ...(article.type === "email" ? [] : [`NOT_EMAIL: the draft is of type "${article.type ?? "?"}".`]),
          ...(article.body?.trim() ? [] : ["EMPTY_BODY: the draft has no text."]),
          ...recipientIssues(article.to, article.cc, await ownAddresses(client, config)),
          ...stateIssues(state, pending_time),
        ];
        if (issues.length > 0) return result({ ok: false, error: "NOT_SENDABLE", issues }, true);

        const formId = randomUUID();
        const imported = await client.request<{ attachments?: unknown[] }>(
          `/tickets/${ticket_id}/shared_draft/import_attachments`,
          { method: "POST", body: { form_id: formId } },
        );
        await client.request(`/tickets/${ticket_id}`, {
          method: "PUT",
          body: {
            ...ticketChanges(state, pending_time),
            article: {
              body: article.body,
              type: "email",
              content_type: article.content_type ?? "text/html",
              internal: false,
              from: article.from,
              to: article.to,
              cc: article.cc ?? "",
              subject: article.subject,
              in_reply_to: article.in_reply_to ?? "",
              subtype: article.subtype ?? "reply",
              form_id: formId,
              shared_draft_id: draftId,
            },
          },
        });

        const sent = await lastSentArticle(client, ticket_id);
        return result({
          ok: true,
          ticket_url: `https://${client.fqdn()}/#ticket/zoom/${ticket_id}`,
          article_id: sent?.id ?? null,
          to: article.to,
          cc: article.cc ?? "",
          subject: article.subject,
          attachments: imported.attachments?.length ?? 0,
          state: state ?? "unchanged",
          draft_removed: !(await hasSharedDraft(client, ticket_id)),
        });
      } catch (err) {
        return result({ ok: false, error: errorText(err) }, true);
      }
    },
  );

  server.tool(
    "zammad_send_reply",
    [
      "Send a Reply-All e-mail on a ticket directly, without a shared draft. Recipients, subject, signature",
      "and quote are built exactly like zammad_create_shared_draft, and reply_html is validated by the same rules.",
      "Sends a real e-mail to the customer: call only after the user explicitly approved this exact text.",
      "Refuses when the ticket has a shared draft (send or overwrite it instead, or pass discard_draft: true).",
    ].join(" "),
    {
      ticket_id: z.number().int().positive().describe("Zammad ticket ID (numeric, from URL: /#ticket/zoom/<id>)."),
      reply_html: z.string().min(1).describe(
        "Reply body as HTML with a nested <div> structure, same rules as zammad_create_shared_draft. " +
        "End with the greeting; the signature is added automatically.",
      ),
      signature_id: z.number().int().positive().optional().describe(
        "Signature ID from /signatures. Default: the signature of the ticket's group.",
      ),
      sign_as: z.string().optional().describe(
        "Login or e-mail of the agent whose name goes into signature and From display name.",
      ),
      extra_cc: z.array(z.string().email()).default([]).describe("Additional CC addresses."),
      quote_locale: z.enum(["en", "de"]).optional().describe("Locale for the quote block lead-in."),
      quote_history: z.enum(["trim", "full"]).optional().describe("How much of the referenced article to quote."),
      discard_draft: z.boolean().default(false).describe(
        "If the ticket has a shared draft, delete it after sending instead of refusing.",
      ),
      state: stateSchema,
      pending_time: pendingTimeSchema,
    },
    async ({ ticket_id, reply_html, signature_id, sign_as, extra_cc, quote_locale, quote_history,
             discard_draft, state, pending_time }) => {
      try {
        if (!(await maySend(client, config))) {
          return result({ ok: false, error: "NOT_ALLOWED", message: "This token may not send e-mails." }, true);
        }
        const htmlIssues = replyHtmlIssues(config, reply_html, quote_locale);
        if (htmlIssues.length > 0) return result({ ok: false, error: "INVALID_REPLY_HTML", issues: htmlIssues }, true);

        const draft = await client.request<SharedDraftResponse>(`/tickets/${ticket_id}/shared_draft`);
        const draftId = draft.shared_draft_id ?? null;
        if (draftId != null && !discard_draft) {
          return result({
            ok: false,
            error: "DRAFT_EXISTS",
            message: "The ticket has a shared draft. Send it with zammad_send_shared_draft, overwrite it, " +
              "or pass discard_draft: true to delete it after sending.",
          }, true);
        }

        const reply = await buildReplyArticle(client, config, {
          ticket_id, reply_html, signature_id, sign_as, extra_cc, quote_locale, quote_history,
        });
        const article = reply.article as DraftArticle;
        const issues = [
          ...recipientIssues(article.to, article.cc, await ownAddresses(client, config)),
          ...stateIssues(state, pending_time),
        ];
        if (issues.length > 0) return result({ ok: false, error: "NOT_SENDABLE", issues }, true);

        const { type_id: _typeId, sender_id: _senderId, ...fields } = reply.article;
        await client.request(`/tickets/${ticket_id}`, {
          method: "PUT",
          body: {
            ...ticketChanges(state, pending_time),
            article: { ...fields, ...(draftId != null ? { shared_draft_id: draftId } : {}) },
          },
        });

        const sent = await lastSentArticle(client, ticket_id);
        return result({
          ok: true,
          ticket_url: `https://${client.fqdn()}/#ticket/zoom/${ticket_id}`,
          article_id: sent?.id ?? null,
          ...reply.meta,
          state: state ?? "unchanged",
          draft_removed: draftId != null ? !(await hasSharedDraft(client, ticket_id)) : null,
        });
      } catch (err) {
        return result({ ok: false, error: errorText(err) }, true);
      }
    },
  );
}
