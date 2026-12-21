#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ZammadClient } from "./api-client.ts";
import { loadConfig, type ServerConfig } from "./config.ts";
import { registerSharedDraftTools } from "./tools/shared-drafts.ts";
import { registerTicketTools } from "./tools/tickets.ts";
import { registerInternalNoteTools } from "./tools/internal-notes.ts";
import { registerScheduleList, registerScheduleWrites } from "./tools/scheduled.ts";
import { maySend, registerSendTools } from "./tools/send.ts";
import { registerOdooReferenceTools } from "./tools/odoo-references.ts";

let config: ServerConfig;
try {
  config = loadConfig();
} catch (err) {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

const client = new ZammadClient(config.zammadHttpToken, config.zammadUrl);

const server = new McpServer({
  name: "zammad-mcp",
  version: "0.1.4",
  description: "MCP Server for Zammad — automated shared drafts with strict reply-HTML validation, fresh signature rendering and German-localised quote blocks.",
});

registerSharedDraftTools(server, client, config);
registerTicketTools(server, client);
registerInternalNoteTools(server, client);
registerOdooReferenceTools(server, client);
registerScheduleList(server, client);

async function main() {
  // Send tools only exist for agents listed in ZAMMAD_SEND_USERS; everyone else never sees them.
  if (config.sendUsers.length > 0) {
    try {
      if (await maySend(client, config)) {
        registerSendTools(server, client, config);
        registerScheduleWrites(server, client, config);
      }
    } catch (err) {
      console.error(`Send tools disabled: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
