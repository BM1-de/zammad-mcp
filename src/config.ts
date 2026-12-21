import type { QuoteHistory, QuoteLocale } from "./lib/compose.ts";

/**
 * Runtime configuration for the Zammad MCP server.
 *
 * All fields are optional except `zammadUrl` and `zammadHttpToken`. When a
 * field is empty, the related feature is disabled (e.g. an empty
 * `bannedNamePatterns` means no `SIGNATURE_DUPLICATE` check). This keeps the
 * server fully functional without any customisation while letting a
 * deployment inject opinionated defaults via env-vars.
 */
export interface ServerConfig {
  /** Zammad REST base URL, e.g. `https://mail.example.com/api/v1/`. */
  zammadUrl: string;
  /** Zammad HTTP token (`Profile → Token Access`). */
  zammadHttpToken: string;
  /** Addresses that should never appear as CC of an outgoing reply. */
  selfEmails: string[];
  /**
   * Patterns of names that must not appear in `reply_html` because they're
   * part of the signature. Stored as raw strings, compiled to RegExp at
   * validation time. Match is case-sensitive and uses word-boundaries.
   */
  bannedNamePatterns: string[];
  /**
   * Greeting that the reply body must contain. When empty, the check is
   * skipped. Useful defaults: "Best regards", "Viele Grüße".
   */
  requiredGreeting: string;
  /**
   * Default locale for the quote block ("On Tuesday, 9 June 2026 at …, X
   * wrote:" vs "Am Dienstag, 09. Juni 2026 um …, schrieb X:"). Overridable
   * per tool call via the `quote_locale` parameter.
   */
  defaultQuoteLocale: QuoteLocale;
  /**
   * How much of the referenced article goes into the quote block. `"trim"`
   * (default) keeps only what the sender wrote in that message and drops the
   * conversation history they quoted themselves; `"full"` quotes the article
   * verbatim. Overridable per tool call via `quote_history`.
   */
  defaultQuoteHistory: QuoteHistory;
  /**
   * Login or e-mail of the agent whose name goes into the signature and the
   * From display name instead of the token owner (ZAMMAD_SIGN_AS). For a
   * service account that drafts replies on behalf of a person. Empty = token
   * owner. Overridable per tool call via `sign_as`.
   */
  signAs: string;
  /**
   * Logins or e-mails of the agents who may send e-mails (ZAMMAD_SEND_USERS). The send tools
   * are only registered when the token owner is in this list. Empty = nobody can send.
   */
  sendUsers: string[];
}

function parseList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const zammadUrl = env.ZAMMAD_URL?.trim();
  const zammadHttpToken = env.ZAMMAD_HTTP_TOKEN?.trim();

  if (!zammadUrl) {
    throw new Error(
      "ZAMMAD_URL environment variable is required, e.g. https://mail.example.com/api/v1/",
    );
  }
  if (!zammadHttpToken) {
    throw new Error(
      "ZAMMAD_HTTP_TOKEN environment variable is required. Generate a token in Zammad: Profile → Token Access",
    );
  }

  const rawLocale = env.ZAMMAD_QUOTE_LOCALE?.trim().toLowerCase();
  const defaultQuoteLocale: QuoteLocale =
    rawLocale === "de" ? "de" : "en";

  const rawHistory = env.ZAMMAD_QUOTE_HISTORY?.trim().toLowerCase();
  const defaultQuoteHistory: QuoteHistory =
    rawHistory === "full" ? "full" : "trim";

  return {
    zammadUrl,
    zammadHttpToken,
    selfEmails: parseList(env.ZAMMAD_SELF_EMAILS),
    bannedNamePatterns: parseList(env.ZAMMAD_BANNED_NAMES),
    requiredGreeting: env.ZAMMAD_REQUIRED_GREETING?.trim() ?? "",
    defaultQuoteLocale,
    defaultQuoteHistory,
    signAs: env.ZAMMAD_SIGN_AS?.trim() ?? "",
    sendUsers: parseList(env.ZAMMAD_SEND_USERS),
  };
}
