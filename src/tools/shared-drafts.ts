import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ZammadClient, ZammadError } from "../api-client.ts";
import { validateReplyHtml } from "../lib/validate.ts";
import { renderSignature } from "../lib/signature.ts";
import type { ServerConfig } from "../config.ts";
import {
  buildQuoteBlock,
  composeFinalBody,
  ensureMessageIdBrackets,
  extractEmail,
  filterSelfFromCc,
  parseAddressList,
  stripSubjectPrefix,
} from "../lib/compose.ts";

interface ZammadArticle {
  id: number;
  sender?: string;
  type?: string;
  internal?: boolean;
  from?: string;
  to?: string;
  cc?: string;
  subject?: string;
  message_id?: string;
  type_id?: number;
  created_at?: string;
  body?: string;
}

interface ZammadUser {
  id?: number;
  login?: string;
  email?: string;
  firstname?: string;
  lastname?: string;
}

/** Agent to sign as (login or e-mail), or the token owner when empty. */
async function resolveSigner(client: ZammadClient, signAs: string): Promise<ZammadUser> {
  if (!signAs) return client.request<ZammadUser>("/users/me");
  const hits = await client.request<ZammadUser[]>("/users/search", {
    params: { query: signAs, limit: 10 },
  });
  const wanted = signAs.toLowerCase();
  const match = (hits ?? []).find(
    (u) => u.login?.toLowerCase() === wanted || u.email?.toLowerCase() === wanted,
  );
  if (!match?.id) throw new Error(`sign_as: no Zammad user with login or e-mail "${signAs}".`);
  return match;
}

interface ZammadTicket {
  group_id?: number;
  customer_id?: number;
}

interface ZammadGroup {
  name?: string;
  email_address_id?: number;
  signature_id?: number | null;
}

interface ZammadEmailAddress {
  email?: string;
}

interface GroupContext {
  fromHeader: string;
  /** Signature configured on the ticket's group, if any. */
  groupSignatureId: number | null;
  /** All sender addresses Zammad owns (falls back to the group's own address). */
  ownAddresses: string[];
}

async function findReplyTargetArticle(
  client: ZammadClient,
  ticketId: number,
): Promise<ZammadArticle> {
  const articles = await client.request<ZammadArticle[]>(
    `/ticket_articles/by_ticket/${ticketId}`,
  );
  if (!articles.length) {
    throw new Error(`Ticket ${ticketId} has no articles — cannot build a reply.`);
  }
  // Never reply to an internal note: its text would be quoted to the customer.
  // Prefer the newest customer e-mail, then any customer article (web form, phone),
  // then any customer-visible article.
  const visible = articles.filter((a) => !a.internal);
  const customer = visible.filter((a) => a.sender === "Customer");
  const target =
    customer.filter((a) => a.type === "email").at(-1) ?? customer.at(-1) ?? visible.at(-1);
  if (!target) {
    throw new Error(`Ticket ${ticketId} has only internal notes — nothing to reply to.`);
  }
  return target;
}

async function resolveGroupContext(
  client: ZammadClient,
  ticketId: number,
  user: ZammadUser,
): Promise<GroupContext> {
  const ticket = await client.request<ZammadTicket>(`/tickets/${ticketId}`);
  if (!ticket.group_id) {
    throw new Error(`Ticket ${ticketId} has no group_id — cannot build a from-header.`);
  }
  const group = await client.request<ZammadGroup>(`/groups/${ticket.group_id}`);
  if (!group.email_address_id) {
    throw new Error(
      `Group "${group.name ?? ticket.group_id}" has no email_address_id and there is no fallback.`,
    );
  }
  const addr = await client.request<ZammadEmailAddress>(
    `/email_addresses/${group.email_address_id}`,
  );
  if (!addr.email) {
    throw new Error(`email_address ${group.email_address_id} has no email field.`);
  }
  const display = `${(user.firstname ?? "").trim()} ${(user.lastname ?? "").trim()}`.trim();

  // Zammad's own addresses never belong in a Reply-All CC (a customer writing to
  // support@ratingstar.de would otherwise get it back as CC). The index needs admin
  // rights on some tokens, so the group's own address is the guaranteed minimum.
  const ownAddresses = [addr.email];
  try {
    const all = await client.request<ZammadEmailAddress[]>("/email_addresses");
    for (const a of all) if (a.email) ownAddresses.push(a.email);
  } catch {
    // keep the group address only
  }

  return {
    fromHeader: display ? `${display} <${addr.email}>` : `<${addr.email}>`,
    groupSignatureId: group.signature_id ?? null,
    ownAddresses,
  };
}

export async function hasSharedDraft(client: ZammadClient, ticketId: number): Promise<boolean> {
  const resp = await client.request<{ shared_draft_id?: number | null }>(
    `/tickets/${ticketId}/shared_draft`,
  );
  return resp.shared_draft_id != null;
}

/** Parameters shared by every tool that writes a reply (draft or direct send). */
export interface ReplyArgs {
  ticket_id: number;
  reply_html: string;
  signature_id?: number;
  sign_as?: string;
  extra_cc: string[];
  quote_locale?: "en" | "de";
  quote_history?: "trim" | "full";
}

export interface BuiltReply {
  article: Record<string, unknown>;
  meta: Record<string, unknown>;
}

/** Validation issues of reply_html under the configured rules (empty = valid). */
export function replyHtmlIssues(config: ServerConfig, replyHtml: string, quoteLocale?: "en" | "de") {
  return validateReplyHtml(replyHtml, {
    bannedNamePatterns: config.bannedNamePatterns,
    requiredGreeting: config.requiredGreeting,
    locale: quoteLocale ?? config.defaultQuoteLocale,
  });
}

/**
 * Builds the Reply-All e-mail article for a ticket: recipients, subject, signature and quote.
 * Does not validate reply_html (see replyHtmlIssues) and writes nothing.
 */
export async function buildReplyArticle(
  client: ZammadClient,
  config: ServerConfig,
  args: ReplyArgs,
): Promise<BuiltReply> {
  const { ticket_id, reply_html, signature_id, sign_as, extra_cc, quote_locale, quote_history } = args;
  const effectiveLocale = quote_locale ?? config.defaultQuoteLocale;
  const effectiveHistory = quote_history ?? config.defaultQuoteHistory;
  const ref = await findReplyTargetArticle(client, ticket_id);
  const signer = await resolveSigner(client, sign_as ?? config.signAs);
  const groupCtx = await resolveGroupContext(client, ticket_id, signer);

  let toEmail = extractEmail(ref.from);
  if (!toEmail.includes("@")) {
    // Web-form and phone articles carry only the customer's name in `from`;
    // the address is on the ticket's customer, like Zammad's own reply form uses it.
    const ticket = await client.request<ZammadTicket>(`/tickets/${ticket_id}`);
    const customer = ticket.customer_id
      ? await client.request<{ email?: string }>(`/users/${ticket.customer_id}`)
      : {};
    toEmail = customer.email?.trim() ?? "";
  }
  if (!toEmail) {
    throw new Error("The reference article has no 'from' header — reply target is unknown.");
  }
  const ccList = filterSelfFromCc(
    [ref.to, ref.cc],
    [...config.selfEmails, ...groupCtx.ownAddresses, toEmail],
  );
  const ccKnown = new Set(parseAddressList(ccList.join(", ")).map((a) => a.email.toLowerCase()));
  for (const extra of extra_cc) {
    if (ccKnown.has(extra.toLowerCase())) continue;
    ccKnown.add(extra.toLowerCase());
    ccList.push(extra);
  }
  const ccString = ccList.join(", ");

  // Plain subject, like Zammad's own reply form: Zammad prepends its configured reply
  // prefix (setting ticket_subject_re) at send time, but only for subtype "reply".
  const subject = stripSubjectPrefix(ref.subject);
  const inReplyTo = ensureMessageIdBrackets(ref.message_id);

  const fromHeader = groupCtx.fromHeader;
  const effectiveSignatureId = signature_id ?? groupCtx.groupSignatureId ?? 1;

  const renderedSig = await renderSignature(
    client,
    effectiveSignatureId,
    ticket_id,
    (sign_as ?? config.signAs) ? signer.id : undefined,
  );

  const fullArticle = await client.request<ZammadArticle>(
    `/ticket_articles/${ref.id}`,
  );
  const originalBody = fullArticle.body ?? "";
  if (!ref.created_at) {
    throw new Error(`Article ${ref.id} has no created_at — cannot build a quote-block date.`);
  }
  const quote = buildQuoteBlock(
    ref.created_at,
    ref.from ?? "",
    originalBody,
    effectiveLocale,
    effectiveHistory,
  );

  const finalBody = composeFinalBody(reply_html, renderedSig, effectiveSignatureId, quote.html);

  return {
    article: {
      body: finalBody,
      type: "email",
      type_id: 1,
      sender_id: 1,
      content_type: "text/html",
      internal: false,
      from: fromHeader,
      to: toEmail,
      cc: ccString,
      subject,
      in_reply_to: inReplyTo,
      subtype: "reply",
    },
    meta: {
      to: toEmail,
      cc: ccString,
      from: fromHeader,
      subject,
      in_reply_to: inReplyTo,
      reference_article_id: ref.id,
      quote_locale: effectiveLocale,
      quote_history: effectiveHistory,
      quote_history_trimmed: quote.trimmed,
      signature_id: effectiveSignatureId,
    },
  };
}

export function registerSharedDraftTools(
  server: McpServer,
  client: ZammadClient,
  config: ServerConfig,
) {
  server.tool(
    "zammad_create_shared_draft",
    [
      "Create or overwrite the shared draft of a Zammad ticket as a Reply-All email.",
      "Auto-detects the most recent customer article and derives to/cc/subject/in_reply_to from it:",
      "to is its sender, cc its other To and Cc recipients without ZAMMAD_SELF_EMAILS.",
      "Renders the agent's signature fresh from Zammad (with placeholder substitution and lazy",
      "loading of related objects) and appends the original article as a localised <blockquote>,",
      "by default stripped of the conversation history the sender quoted themselves (quote_history).",
      "PUT semantics: any existing draft on the ticket is overwritten, unless keep_existing is true.",
      "The signature defaults to the one configured on the ticket's group.",
      "",
      "reply_html validation (always on for universal rules, conditional for configured ones):",
      "- universal: no top-level <p>, no <br><br>, no typed bullet lists (lines starting with - – • *; use <ul><li>),",
      "no ASCII straight quotes \", no ASCII apostrophe ' inside words",
      "- when ZAMMAD_BANNED_NAMES is set: body must not contain any banned name",
      "- when ZAMMAD_REQUIRED_GREETING is set: body must contain that greeting",
    ].join(" "),
    {
      ticket_id: z.number().int().positive().describe(
        "Zammad ticket ID (numeric, from URL: /#ticket/zoom/<id>).",
      ),
      reply_html: z.string().min(1).describe(
        "Reply body as HTML with a nested <div> structure. Example: " +
        "<div><div>Hello Mr Smith,</div><div><br></div>" +
        "<div>thank you for your message ...</div><div><br></div>" +
        "<div>Best regards</div></div>. " +
        "Lists: <div><ul><li>First</li><li>Second</li></ul></div> with <div><br></div> before and after — " +
        "never lines starting with a dash. End with the greeting; the empty line before the signature is added automatically.",
      ),
      signature_id: z.number().int().positive().optional().describe(
        "Signature ID from /signatures. When omitted, the signature of the ticket's group is used " +
        "(fallback 1). Zammad appends the group signature again below the quote if a different one is set.",
      ),
      sign_as: z.string().optional().describe(
        "Login or e-mail of the agent whose name goes into signature and From display name " +
        "(default: ZAMMAD_SIGN_AS, else the token owner). For service accounts drafting on behalf of a person.",
      ),
      keep_existing: z.boolean().default(false).describe(
        "If true and the ticket already has a shared draft, leave it untouched and return " +
        "error DRAFT_EXISTS instead of overwriting it (for automated runs).",
      ),
      extra_cc: z.array(z.string().email()).default([]).describe(
        "Additional CC addresses to add on top of the automatic Reply-All set.",
      ),
      quote_locale: z.enum(["en", "de"]).optional().describe(
        "Locale for the quote block lead-in. 'en' → \"On Tuesday, 9 June 2026 at 10:00:00, X wrote:\". " +
        "'de' → \"Am Dienstag, 09. Juni 2026 um 10:00:00, schrieb X:\". " +
        "When omitted, falls back to ZAMMAD_QUOTE_LOCALE (server default).",
      ),
      quote_history: z.enum(["trim", "full"]).optional().describe(
        "How much of the referenced article to quote. 'trim' keeps only what the sender wrote in " +
        "that message and drops the conversation history they quoted themselves — keeps long threads short. " +
        "'full' quotes the article verbatim. When omitted, falls back to ZAMMAD_QUOTE_HISTORY " +
        "(server default: 'trim').",
      ),
    },
    async ({ ticket_id, reply_html, signature_id, sign_as, keep_existing, extra_cc, quote_locale, quote_history }) => {
      const issues = replyHtmlIssues(config, reply_html, quote_locale);
      if (issues.length > 0) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                { ok: false, error: "INVALID_REPLY_HTML", issues },
                null,
                2,
              ),
            },
          ],
          isError: true,
        };
      }

      try {
        if (keep_existing && (await hasSharedDraft(client, ticket_id))) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    ok: false,
                    error: "DRAFT_EXISTS",
                    message: "The ticket already has a shared draft; it was left untouched.",
                    ticket_url: `https://${client.fqdn()}/#ticket/zoom/${ticket_id}`,
                  },
                  null,
                  2,
                ),
              },
            ],
            isError: true,
          };
        }

        const reply = await buildReplyArticle(client, config, {
          ticket_id, reply_html, signature_id, sign_as, extra_cc, quote_locale, quote_history,
        });
        const payload = { new_article: reply.article, ticket_attributes: {} };

        const draftResp = await client.request<{ id?: number }>(
          `/tickets/${ticket_id}/shared_draft`,
          { method: "PUT", body: payload },
        );

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  ok: true,
                  ticket_url: `https://${client.fqdn()}/#ticket/zoom/${ticket_id}`,
                  ...reply.meta,
                  draft_id: draftResp.id ?? null,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        const msg = err instanceof ZammadError
          ? `Zammad API error (${err.status}) on ${err.path}: ${err.bodyText}`
          : err instanceof Error
            ? err.message
            : String(err);
        return {
          content: [
            { type: "text", text: JSON.stringify({ ok: false, error: msg }, null, 2) },
          ],
          isError: true,
        };
      }
    },
  );
}
