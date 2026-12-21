import { test } from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../src/config.ts";
import { registerScheduleList, registerScheduleWrites } from "../src/tools/scheduled.ts";
import type { ZammadClient } from "../src/api-client.ts";

const create = "zammad_schedule_reply", update = "zammad_update_scheduled_reply";
const cancel = "zammad_cancel_scheduled_reply", list = "zammad_list_scheduled_replies";
const message = { ticket_id: 7, approved: true, to: ["customer@example.org"], subject: "Example",
  body: "Approved text", content_type: "text/plain", send_at: "2099-01-02T12:00:00+01:00" };
const existing = { ticket_id: 7, scheduled_id: 9, approved: true, expected_updated_at: "one" };

async function setup(t: import("node:test").TestContext) {
  const config = loadConfig({ ZAMMAD_URL: "https://example.org/api/v1", ZAMMAD_HTTP_TOKEN: "test",
    ZAMMAD_SEND_USERS: "agent", ZAMMAD_SELF_EMAILS: "support@example.org" });
  const state = { allowed: true, writes: 0, rows: [] as any[], lost: false };
  const api = { async request(path: string, opts: any = {}) {
    if (path === "/users/me") return { login: state.allowed ? "agent" : "other" };
    if (path === "/email_addresses") return [{ email: "channel@example.org" }];
    if (!opts.method) {
      assert.equal(path, "/scheduled_articles");
      assert.deepEqual(opts.params, { ticket_id: 7 });
      return state.rows;
    }
    state.writes++;
    const data = opts.body && JSON.parse(JSON.stringify(opts.body));
    if (opts.method === "POST") {
      assert.equal(path, "/scheduled_articles");
      assert.equal(data.type, "email");
      assert.equal(data.sender, "Agent");
      assert.equal(data.approved, undefined);
      state.rows.push({ ...data, id: 9, updated_at: "one", state: "pending" });
    } else {
      assert.equal(path, "/scheduled_articles/9");
      Object.assign(state.rows[0], opts.method === "DELETE" ? { state: "canceled" } : data, { updated_at: "two" });
    }
    if (state.lost) throw Error("connection lost");
    return state.rows[0];
  } } as unknown as ZammadClient;
  const server = new McpServer({name:"test",version:"1"});
  registerScheduleList(server, api);
  registerScheduleWrites(server, api, config);
  const c = new Client({name:"test",version:"1"});
  const [a,b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), c.connect(b)]);
  t.after(async () => { await c.close(); await server.close(); });
  async function call(name: string, args: object, failure = false) {
    const r = await c.callTool({ name, arguments: { ...args } });
    const text = (r.content as { text: string }[])[0].text;
    assert.equal(Boolean(r.isError),failure,text);
    return failure ? text : JSON.parse(text);
  }
  return {state, call};
}

test("schedule, list, reschedule with content and cancel", async t => {
  const { call, state } = await setup(t);
  assert.equal((await call(create,message)).state,"pending");
  assert.equal((await call(list,{ticket_id:7}))[0].id,9);
  const changed = await call(update,{...existing,body:"Changed",send_at:"2099-02-01T10:00:00Z"});
  assert.equal(changed.body,"Changed");
  assert.equal(changed.to,message.to[0]);
  assert.match(await call(cancel,existing,true),/SCHEDULE_CHANGED/);
  assert.equal((await call(cancel,{...existing,expected_updated_at:"two"})).state,"canceled");
  await call(update,{...existing,body:"Too late"},true);
  assert.equal(state.writes,3);
});

test("no write without approval, authorization, valid recipients and future timestamp",async t=>{
  const { call,state } = await setup(t);
  for (const change of [{approved:false},{approved:undefined},{send_at:"2099-01-01T00:00:00"},
    {send_at:"2020-01-01T12:00:00Z"},{to:["support@example.org"]},{cc:["channel@example.org"]},
    {body:" "},{subject:"A\r\nB"}]) await call(create,{...message,...change},true);
  state.allowed=false;
  for (const [name,args] of [[create,message],[cancel,existing],[update,{...existing,body:"Changed"}]] as const)
    assert.match(await call(name,args,true),/NOT_ALLOWED/);
  assert.equal(state.writes,0);
});

test("reject cross-ticket data and duplicates after a lost response",async t=>{
  const { call,state } = await setup(t);
  state.lost=true;
  assert.match(await call(create,message,true),/WRITE_UNCONFIRMED/);
  assert.match(await call(create,message,true),/ALREADY_SCHEDULED/);
  state.rows[0].ticket_id=8;
  assert.match(await call(cancel,existing,true),/TICKET_MISMATCH/);
  assert.equal(state.writes,1);
});
