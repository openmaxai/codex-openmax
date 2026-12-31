import { CwsAgentBridge, CwsHttpClient } from "@openmaxai/openmax-agent-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { createSdkCwsBridge, type SdkInboundDeliver } from "../src/bridge/sdk-bridge.js";

const members = [
	{ member_id: "zhang", display_name: "张三" },
	{ member_id: "ann", display_name: "Ann" },
	{ member_id: "alice", display_name: "Alice" },
	{ member_id: "wong", display_name: "Alice Wong" },
];
const mention = (id: string) => [{ type: "member", member_id: id }];
const detailPath = "/api/v1/conversations/topic";
const rosterPath = "/api/v1/conversations/group/members";
const sendPath = `${detailPath}/messages`;

async function setup(conversation: { type: string; parent_conversation_id?: string } = {
	type: "GROUP", parent_conversation_id: "group",
}, conversationId = "topic") {
	const conversationPath = `/api/v1/conversations/${conversationId}`;
	const messagePath = `${conversationPath}/messages`;
	const requests: { path: string; token: string | null; body: any }[] = [];
	const reply = { conversationId: conversation.parent_conversation_id ?? conversationId, content: "@张三 看一下" };
	let fail: ((path: string) => Promise<void>) | undefined;
	const http = new CwsHttpClient({
		baseUrl: "https://fake.invalid",
		resolveDefaultOrgId: () => "default",
		tokenManager: { getAccessToken: async (org: string) => org },
		fetch: async (url: string, init: RequestInit) => {
			const path = new URL(url).pathname;
			const token = new Headers(init.headers).get("authorization");
			requests.push({ path, token, body: init.body ? JSON.parse(String(init.body)) : null });
			await fail?.(path);
			let data: object;
			switch (path) {
				case conversationPath: data = conversation; break;
				case rosterPath: data = token === "Bearer other" ? members : []; break;
				case messagePath: data = { id: "out" }; break;
				default: throw new Error(`Unexpected request ${path}`);
			}
			return Response.json({ data, request_id: "fake-request" });
		},
	});
	let deliver!: SdkInboundDeliver;
	const bridge = createSdkCwsBridge((fn) => {
		deliver = fn;
		return new CwsAgentBridge({ http, orgConfigs: [{ org_id: "default" }, { org_id: "other" }] });
	}, http);
	bridge.onInbound(async () => ({ ok: true, runtimeSession: "session" }));
	const endpoint = conversation.parent_conversation_id
		? `${conversation.parent_conversation_id}|thread:${conversationId}` : conversationId;
	const msg = { conversationId: reply.conversationId, messageId: "in", text: "hi", endpoint };
	await deliver({ ...msg, orgId: "default", conversationId: "other-conversation" }, "other-conversation");
	await deliver({ ...msg, orgId: "other" }, msg.endpoint);
	return {
		requests,
		send: (content = reply.content) => bridge.send({ ...reply, content }),
		failWith: (fn?: typeof fail) => { fail = fn; },
		sends: () => requests.filter(({ path }) => path === messagePath).map(({ body }) => body),
	};
}

afterEach(() => vi.useRealTimers());

it.each([
	{ conversationId: "group", conversation: { type: "GROUP" } },
	{ conversationId: "topic", conversation: { type: "GROUP", parent_conversation_id: "group" } },
])("emits top-level mentions in $conversationId using the sending organization's group roster", async ({ conversationId, conversation }) => {
	const app = await setup(conversation, conversationId);
	const conversationPath = `/api/v1/conversations/${conversationId}`;
	const messagePath = `${conversationPath}/messages`;
	expect(await app.send()).toEqual({ ok: true, messageId: "out" });
	expect(app.requests.map(({ path, token }) => [path, token])).toEqual([
		[conversationPath, "Bearer other"], [rosterPath, "Bearer other"], [messagePath, "Bearer other"],
	]);
	expect(app.sends()[0].mentions).toEqual(mention("zhang"));
	await app.send();
	expect(app.requests.map(({ path }) => path)).toEqual([conversationPath, rosterPath, messagePath, messagePath]);
});

it("sends plain text with no additional requests or mention fields", async () => {
	const app = await setup();
	await app.send("hello");
	expect(app.requests.map(({ path }) => path)).toEqual([sendPath]);
	expect(app.sends()[0]).toEqual({
		client_msg_id: expect.any(String), type: "AGENT_TEXT",
		content: { content_type: "text", body: { text: "hello" }, attachments: [] },
	});
});

it.each([
	{ type: "DM" },
	{ type: "DM", parent_conversation_id: "group" },
])("skips the roster for $type with parent $parent_conversation_id", async (conversation) => {
	const app = await setup(conversation);
	await app.send("@张三");
	expect(app.requests.map(({ path }) => path)).toEqual([detailPath, sendPath]);
	await app.send("@张三");
	expect(app.requests.map(({ path }) => path)).toEqual([detailPath, sendPath, sendPath]);
	expect(app.sends().map((body) => body.content.body.text)).toEqual(["@张三", "@张三"]);
	expect(app.sends().every((body) => !("mentions" in body))).toBe(true);
});

it.each<[string, string[]]>([
	["@Anna", []], ["@ann.chen", []], ["@Ann_x", []], ["@Ann.", ["ann"]],
	["@Ann-", ["ann"]], ["@Ann，", ["ann"]], ["@alice wong", ["wong"]],
])("resolves the name boundary in %s", async (content, ids) => {
	const app = await setup();
	await app.send(content);
	expect(app.sends()[0].mentions).toEqual(ids.length ? mention(ids[0]) : undefined);
});

it.each([detailPath, rosterPath])("falls back and retries after failure at %s", async (path) => {
	vi.useFakeTimers();
	const app = await setup();
	app.failWith(async (actual) => { if (actual === path) throw new Error("unavailable"); });
	await app.send();
	expect(app.sends()).toHaveLength(1);
	expect(app.sends()[0].mentions).toBeUndefined();
	app.failWith();
	await vi.advanceTimersByTimeAsync(4_999);
	await app.send();
	expect(app.sends()[1].mentions).toBeUndefined();
	await vi.advanceTimersByTimeAsync(1);
	await app.send();
	expect(app.sends()[2].mentions).toEqual(mention("zhang"));
});

it.each([detailPath, rosterPath])("sends once by the deadline and uses a late success at %s", async (path) => {
	vi.useFakeTimers();
	const app = await setup();
	let resume!: () => void;
	const barrier = new Promise<void>((resolve) => { resume = resolve; });
	app.failWith(async (actual) => { if (actual === path) await barrier; });
	const send = app.send();
	await vi.advanceTimersByTimeAsync(2_999);
	expect(app.sends()).toHaveLength(0);
	await vi.advanceTimersByTimeAsync(1);
	expect(app.sends()).toHaveLength(1);
	expect(await send).toEqual({ ok: true, messageId: "out" });
	expect(app.sends()).toHaveLength(1);
	expect(app.sends()[0].mentions).toBeUndefined();
	resume();
	await vi.advanceTimersByTimeAsync(0);
	await app.send();
	expect(app.sends()[1].mentions).toEqual(mention("zhang"));
});

it("uses a stale roster during failure and refreshes five seconds later", async () => {
	vi.useFakeTimers();
	const app = await setup();
	await app.send();
	await vi.advanceTimersByTimeAsync(60_000);
	app.failWith(async (path) => { if (path === rosterPath) throw new Error("unavailable"); });
	await app.send();
	expect(app.sends()[1].mentions).toEqual(mention("zhang"));
	app.failWith();
	await vi.advanceTimersByTimeAsync(5_000);
	await app.send();
	expect(app.requests.filter(({ path }) => path === rosterPath)).toHaveLength(3);
	expect(app.requests.filter(({ path }) => path === detailPath)).toHaveLength(1);
});
