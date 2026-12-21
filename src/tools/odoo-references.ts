import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ZammadClient, ZammadError } from "../api-client.ts";

// Routes of the Zammad package "OdooIntegration" (github.com/BM1-de/zammad-odoo).
const BASE = "/integration/odoo/ticket";

export const ODOO_MODELS = ["project.project", "project.task", "sale.order", "account.move"] as const;

interface OdooPartner {
  id?: number;
  name?: string;
  url?: string;
}

interface OdooRecord {
  model: string;
  id: number;
  title?: string;
  type?: string;
  url?: string;
}

interface TicketOdooInfo {
  contact?: OdooPartner | null;
  company?: OdooPartner | null;
  references?: OdooRecord[];
  models?: { model: string; label: string }[];
  timesheet?: { enabled?: boolean; chosen_task_id?: number | null };
}

const ticketId = z.number().int().positive().describe(
  "Zammad ticket ID (numeric, from URL: /#ticket/zoom/<id>), not the ticket number.",
);
const model = z.enum(ODOO_MODELS).describe(
  "Odoo model: project.project (project), project.task (task), sale.order (quotation/order), account.move (invoice).",
);
const recordId = z.number().int().positive().describe("ID of the Odoo record (from its Odoo URL: …&id=<id>).");

function partner(p: OdooPartner | null | undefined) {
  return p ? { id: p.id ?? null, name: p.name ?? null, url: p.url ?? null } : null;
}

export function summarise(ticket_id: number, info: TicketOdooInfo, fqdn: string) {
  return {
    ticket_url: `https://${fqdn}/#ticket/zoom/${ticket_id}`,
    contact: partner(info.contact),
    company: partner(info.company),
    references: (info.references ?? []).map((r) => ({
      model: r.model,
      id: r.id,
      title: r.title ?? null,
      type: r.type ?? null,
      url: r.url ?? null,
    })),
    available_models: (info.models ?? []).map((m) => m.model),
    timesheet_sync: info.timesheet?.enabled ?? false,
  };
}

function errorMessage(err: unknown): string {
  if (err instanceof ZammadError) {
    if (err.status === 404 && err.path.startsWith(BASE)) {
      return `Zammad API 404 on ${err.path}: ticket not found, or the Odoo package is not installed. ` +
        "ZAMMAD_URL must end in /api/v1 exactly once.";
    }
    return `Zammad API error (${err.status}) on ${err.path}: ${err.bodyText}`;
  }
  return err instanceof Error ? err.message : String(err);
}

function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify({ ok: true, ...(data as object) }, null, 2) }] };
}

function fail(err: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: errorMessage(err) }, null, 2) }],
    isError: true,
  };
}

async function load(client: ZammadClient, ticket_id: number) {
  const info = await client.request<TicketOdooInfo>(`${BASE}/${ticket_id}`);
  return summarise(ticket_id, info, client.fqdn());
}

export function registerOdooReferenceTools(server: McpServer, client: ZammadClient) {
  server.tool(
    "zammad_list_odoo_references",
    [
      "List the Odoo records linked to a Zammad ticket (sidebar \"Odoo\"): projects, tasks,",
      "quotations/orders and invoices, each with title and Odoo link. Also returns the Odoo",
      "contact and company matched to the ticket customer and whether timesheet sync is on.",
    ].join(" "),
    { ticket_id: ticketId },
    async ({ ticket_id }) => {
      try {
        return ok(await load(client, ticket_id));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "zammad_add_odoo_reference",
    [
      "Link an Odoo record (project, task, quotation/order or invoice) to a Zammad ticket;",
      "it then shows in the ticket's \"Odoo\" sidebar. Give model and id, or an Odoo record URL.",
      "Linking an already linked record changes nothing. Side effect: when timesheet sync is",
      "enabled, Zammad then books the ticket's time entries that are not in Odoo yet onto the",
      "linked task or project (book_pending_time). Check time_unit or the list tool first if",
      "that would book time twice. Returns the ticket's references after the change.",
    ].join(" "),
    {
      ticket_id: ticketId,
      model: model.optional(),
      id: recordId.optional(),
      url: z.string().url().optional().describe(
        "Alternative to model + id: link to the Odoo record, e.g. https://odoo.example.org/odoo/project/116.",
      ),
    },
    async ({ ticket_id, model, id, url }) => {
      if (!url && !(model && id)) return fail(new Error("Give model and id, or url."));
      try {
        const body = url ? { url } : { model, id };
        await client.request(`${BASE}/${ticket_id}/references`, { method: "POST", body });
        return ok(await load(client, ticket_id));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    "zammad_remove_odoo_reference",
    [
      "Remove the link between a Zammad ticket and an Odoo record. Only the link is removed;",
      "the Odoo record and time already booked to Odoo stay. Returns the ticket's references",
      "after the change.",
    ].join(" "),
    { ticket_id: ticketId, model, id: recordId },
    async ({ ticket_id, model, id }) => {
      try {
        await client.request(`${BASE}/${ticket_id}/references`, { method: "DELETE", params: { model, id } });
        return ok(await load(client, ticket_id));
      } catch (err) {
        return fail(err);
      }
    },
  );
}
