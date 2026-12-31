// The first successful policy read establishes the baseline. A fresh process adopts a
// stored server policy, or seeds from local config when the server has no row.
// Web edits arrive as events and GET /policy keeps returning the last reported values
// until the agent sends PUT /reported-policy. Buffer validated edits until the baseline
// arrives, then apply them and report the complete policy. Reports, retries and periodic
// reconciliation share one queue per org so a GET cannot undo a still-pending edit.
// Periodic reconciliation pulls when the policy is clean and pushes when edits are pending.
// The explicit report-policy command can still force a one-shot PUT of the local file.
import type { ConfigProvider, Logger } from "./runtime-config.js";
import type { OrgConfig, OrgAccess } from "./config.js";
import type { ApplyAccessChange } from "./config-events.js";
import type { HttpForOrg } from "./owner-sync.js";
import { everyMs } from "./scheduler.js";
// The gate's own enums, not a local copy: decideInbound branches on these exact strings, so
// a value it cannot read is a value that silently skips a gate. Re-exported from the package
// root (src/index.js `export * from './protocol/access-policy.js'`).
import { VALID_DM_POLICIES, VALID_GROUP_SCOPES, VALID_GROUP_MODES } from "@openmaxai/openmax-agent-sdk";

/**
 * Keep a server-supplied enum value only when the SDK's gate can actually read it.
 *
 * decideInbound tests group scope against 'disabled' and 'allowlist' and mode against
 * 'mention'; every other string falls through to handle:true. So an out-of-enum value
 * arriving on the wire (schema drift, a scope added server-side later, a proxy surprise)
 * would not merely be ignored — it would DISABLE the gate it was meant to configure.
 * Falls back to the local value, never to the server's own wider default.
 */
function adoptEnum(set: { has(v: string): boolean }, incoming: unknown, local: unknown, conservative: string): string {
	if (typeof incoming === "string" && set.has(incoming)) return incoming;
	if (typeof local === "string" && set.has(local)) return local;
	return conservative;
}

/**
 * HTTP surface this module needs: owner-sync's read-only `HttpForOrg` plus the PUT.
 * Declared as an EXTENSION rather than added to HttpForOrg so the existing read-only
 * fakes in test/owner-sync.test.ts and test/config-events.test.ts keep type-checking —
 * their "throw on anything unexpected" behaviour is a feature worth preserving. The
 * real SDK CwsHttpClient satisfies both structurally, so cli.ts passes one client
 * to both modules.
 */
export interface HttpPolicy extends HttpForOrg {
	putForOrg(orgId: string, path: string, body: unknown): Promise<unknown>;
}

/** One group entry on the wire (cws-core agentGroupPolicyItem). */
export interface ReportedGroupPolicy {
	conversation_id: string;
	mode: string;
	allow_from: string[];
}

/** PUT /api/v1/agents/{id}/reported-policy body (cws-core reportPolicyRequest.Body). */
export interface ReportedPolicy {
	dm_policy: string;
	dm_allowlist: string[];
	groups: ReportedGroupPolicy[];
	group_scope: string;
	group_allowlist: string[];
}

/** GET /api/v1/agents/{id}/policy body (cws-core getPolicyResponse.Body, read fields). */
export interface ServerPolicySnapshot {
	dm_policy?: string;
	dm_allowlist?: string[];
	groups?: Array<{ conversation_id?: string; mode?: string; allow_from?: string[] }>;
	/** Two wire forms in circulation — see normalizeUpdatedAt. */
	updated_at?: number | string | null;
	group_scope?: string;
	group_allowlist?: string[];
}

export type ReconcileOutcome =
	| "skipped:no-member-id"
	| "skipped:unsupported-http"
	| "skipped:get-failed"
	| "seeded"
	| "adopted"
	| "pushed"
	| "push-failed"
	| "noop";

/**
 * Group modes that are meaningful end to end — used on BOTH directions, for two reasons
 * that happen to select the same pair.
 *
 * Enforcement: decideInbound special-cases mode === 'mention' and nothing else, so 'smart'
 * and 'mention' are the only modes the gate can act on. This is why the SDK's own
 * VALID_GROUP_MODES is the wrong set to clamp an ADOPTED mode against: it contains
 * 'silent', which the gate does not implement, so a stored 'silent' behaves like 'smart'
 * and answers every message — the clamp would fire for values nobody sends and no-op for
 * the one the server actually sends (cws-core does store 'silent'; config-events.ts:21
 * accepts it on the push channel and drops the entry rather than storing the mode).
 *
 * Reporting: cws-comm's
 * ReportPolicy validates every group's mode against smart|mention and returns an
 * InputError for the FIRST offender, which fails the WHOLE report (400) — one silent
 * group would sink the entire snapshot. Such a group is therefore dropped from `groups`
 * AND from `group_allowlist` (leaving it in the allowlist while omitting its settings
 * would re-open it at the server's default mention mode).
 *
 * NOTE on what 'silent' actually does, since it is easy to assume otherwise: the SDK gate
 * has no 'silent' branch. decideInbound special-cases mode === 'mention' only, so a group
 * left at mode 'silent' behaves like 'smart' — it answers EVERY message. "Configured but
 * not participating" is produced by config-events.ts deleting the entry, not by storing
 * the mode. That is also why the adopt path does not carry local 'silent' entries over: a
 * preserved entry would answer everything in a group the owner silenced, which is worse
 * than the group falling out of the allowlist.
 */
const ENFORCEABLE_GROUP_MODES = new Set(["smart", "mention"]);

/**
 * Wire form of "everyone in this group may trigger me".
 *
 * The SDK's decideInbound (protocol/access-policy.js) treats undefined, [] and a list
 * containing '*' as identical — all three skip the allowFrom gate — but the server
 * stores what it is given, and `[]` is a TRUTHY empty array in JS, so the tempting
 * `allowFrom || ['*']` yields `[]` and would be shown as "nobody" by the settings page.
 * Normalize all three to the explicit ['*'].
 */
/**
 * updated_at as an opaque monotonic token.
 *
 * Two wire forms are in circulation for the same field: cws-core's BFF sends a number
 * (unix seconds) and cws-comm's own HTTP surface sends RFC3339. `Number(v) || 0` yields 0
 * forever on the string form, which would be read as "no policy row" — turning the seed
 * branch into an unconditional PUT every tick, exactly the erasure this module exists to
 * prevent. Only equality and zero-ness are ever compared, so the unit does not matter;
 * being parseable does.
 */
/** Tolerate a non-array container: the module header promises nothing here throws. */
function arr<T>(v: unknown): T[] {
	return Array.isArray(v) ? (v as T[]) : [];
}

function normalizeUpdatedAt(v: unknown): number {
	if (typeof v === "number") return Number.isFinite(v) ? v : 0;
	if (typeof v === "string" && v.trim()) {
		const n = Number(v);
		if (Number.isFinite(n)) return n;
		const t = Date.parse(v);
		if (Number.isFinite(t)) return t;
	}
	return 0;
}

function normalizeAllowFrom(list: string[] | undefined): string[] {
	if (!Array.isArray(list) || list.length === 0) return ["*"];
	return [...list];
}

/**
 * Project the local `access` block onto the reported-policy wire shape.
 *
 * Every default here is the LITERAL sentinel the SDK's decideInbound applies, so what
 * the dashboard shows is what the agent actually enforces:
 *   dmPolicy    ?? 'owner'      (access-policy.js: `access.dmPolicy || 'owner'`)
 *   dmAllowFrom ?? []           (`access.dmAllowFrom || []`)
 *   groupPolicy ?? 'allowlist'  (`access.groupPolicy || 'allowlist'`)
 *   group mode  ?? 'mention'    (`groupCfg?.mode || 'mention'`)
 *
 * `group_scope` is ALWAYS sent explicitly: cws-core's report-policy handler coerces an
 * absent group_scope to "open" (agent_policy.go, `groupScope := "open"` when the pointer
 * is nil), i.e. omitting it would silently publish "reachable from every group" —
 * the exact opposite of the SDK's local 'allowlist' default.
 *
 * `group_allowlist` is derived from the reported groups' ids: the local model has no
 * separate allowlist, membership in `groups{}` IS the allowlist (decideInbound's
 * `policy === 'allowlist' && !groupCfg` gate).
 *
 * The owner's DM exemption (decideInbound `dm:owner-exempt`) has no server-side
 * expression. The owner is deliberately NOT injected into dm_allowlist: that would
 * publish a member-scoped grant the local policy does not have, and it would survive a
 * later owner transfer in the server's list.
 */
export function buildReportedPolicy(access: OrgAccess = {}): ReportedPolicy {
	const groups = Object.entries(access.groups || {})
		.map(([conversationId, cfg]) => ({
			conversation_id: conversationId,
			mode: cfg?.mode || "mention",
			allow_from: normalizeAllowFrom(cfg?.allowFrom),
		}))
		.filter((g) => ENFORCEABLE_GROUP_MODES.has(g.mode))
		// Sorted so the body (and therefore the fingerprint) is a deterministic function
		// of the access block, independent of key insertion order.
		.sort((a, b) => (a.conversation_id < b.conversation_id ? -1 : a.conversation_id > b.conversation_id ? 1 : 0));
	return {
		dm_policy: access.dmPolicy || "owner",
		dm_allowlist: [...(access.dmAllowFrom || [])],
		groups,
		group_scope: access.groupPolicy || "allowlist",
		group_allowlist: groups.map((g) => g.conversation_id),
	};
}

/**
 * Turn a server snapshot into a local `access` block (the pull direction).
 *
 * Membership derivation depends on the scope, because the server keeps allowlist
 * membership and per-group settings in two columns with different lifetimes:
 *
 * - Under 'allowlist' the `group_allowlist` column IS the authoritative membership list
 *   and `groups[]` only supplies mode/allowFrom for ids on it. Unioning here would
 *   resurrect a revoked group: cws-comm's UpdateGroupAllowlist("remove") drops the id
 *   from the allowlist and LEAVES the per-group row (agent_policy_service.go — the
 *   function contains no DeleteAgentGroupPolicies call), so the surviving row would put
 *   the group straight back and the owner's revocation could never stick.
 * - Under 'open'/'disabled' the allowlist is not a gate, so the two are unioned to keep
 *   per-group modes that would otherwise be lost.
 *
 * An id allowlisted with no per-group row yet (the UI's "add group" path) is still
 * adopted in both cases; its synthesized entry matches config-events.ts's own
 * group_allowlist_changed default, `{mode:'mention', allowFrom:['*']}`.
 *
 * Every enum arrives through adoptEnum: absent, empty AND out-of-enum values all fall
 * back to the local value, then to the conservative literal — never to the server's own
 * wider default. A malformed response must never widen the agent's exposure.
 */
export function adoptServerPolicy(snapshot: ServerPolicySnapshot | null | undefined, local: OrgAccess = {}): OrgAccess {
	const groupPolicy = adoptEnum(VALID_GROUP_SCOPES, snapshot?.group_scope, local.groupPolicy, "allowlist");

	// Per-group settings, keyed by conversation. Modes are clamped against the gate's enum
	// and fall back to whatever this conversation already had locally.
	const rows: NonNullable<OrgAccess["groups"]> = {};
	// 'silent' is not a mode this side can store: the gate cannot enforce it, so keeping it
	// verbatim answers everything and clamping it to 'mention' answers on @ — both contradict
	// the owner. It is a DROP SIGNAL, exactly as config-events.ts:108 treats the same value
	// arriving on the WS channel ("'silent' means don't participate → drop the entry"). Handled
	// here rather than in adoptEnum because the conversation must also leave the membership set
	// below: under allowlist scope the id is still sitting in the server's group_allowlist, and
	// synthesising a default entry for it would put the group straight back.
	const silenced = new Set<string>();
	for (const g of arr<{ conversation_id?: string; mode?: string; allow_from?: string[] }>(snapshot?.groups)) {
		const id = g?.conversation_id;
		if (!id) continue;
		if (g?.mode === "silent") {
			silenced.add(id);
			continue;
		}
		rows[id] = {
			mode: adoptEnum(ENFORCEABLE_GROUP_MODES, g?.mode, local.groups?.[id]?.mode, "mention"),
			allowFrom: normalizeAllowFrom(g?.allow_from),
		};
	}

	const allowlist = arr<string>(snapshot?.group_allowlist).filter(Boolean);
	const ids = (groupPolicy === "allowlist" ? allowlist : [...new Set([...Object.keys(rows), ...allowlist])]).filter((id) => !silenced.has(id));

	const groups: NonNullable<OrgAccess["groups"]> = {};
	for (const id of ids) groups[id] = rows[id] || { mode: "mention", allowFrom: ["*"] };

	return {
		dmPolicy: adoptEnum(VALID_DM_POLICIES, snapshot?.dm_policy, local.dmPolicy, "owner"),
		dmAllowFrom: [...arr<string>(snapshot?.dm_allowlist)],
		groupPolicy,
		groups,
	};
}

/**
 * Stable identity of the local policy AS REPORTED.
 *
 * Fingerprinting the projection rather than the raw access block buys two properties the
 * reconcile depends on: a local edit with no wire effect (a group left at its default
 * mode, an allowFrom of [] rewritten to ['*']) does not trigger a pointless PUT, and an
 * adopted snapshot fingerprints identically to the local block it was written into, so
 * the adopt path can recognise "already agreed" and skip the disk write.
 */
export function accessFingerprint(access: OrgAccess = {}): string {
	return JSON.stringify(buildReportedPolicy(access));
}

/** Per-process baseline. A fresh process reads the server even when local config is stale. */
interface PolicyMarker {
	/** accessFingerprint of the local block at that point. */
	fp: string;
	/** Normalized updated_at, or undefined until an accepted report is read back. */
	serverUpdatedAt: number | undefined;
}

function errStatus(err: unknown): number {
	return Number((err as { status?: unknown } | null)?.status) || 0;
}

function errText(err: unknown): string {
	const e = err as { message?: unknown; body?: unknown } | null;
	let text = typeof e?.message === "string" ? e.message : String(err);
	if (e?.body !== undefined) {
		try {
			text += ` ${JSON.stringify(e.body)}`;
		} catch {
			// non-serializable body — the message alone has to do.
		}
	}
	return text;
}

/**
 * Discriminate "the report named a group the server rejects" from "the endpoint does
 * not exist", both of which arrive as 404.
 *
 * cws-comm's ReportPolicy calls verifyAgentGroupMember for every reported group and
 * returns ErrNotFound (→ 404) wrapped as `group <conversation_id>: …` when the agent is
 * no longer a member of that conversation; a bad mode arrives the same way as a 400.
 * Both name the offending conversation, so the test is "does the error text contain one
 * of the conversation ids WE just reported" — that does not depend on the server's
 * wording. Treating every 404 as "endpoint missing" and then going permanently quiet
 * (the zylos behaviour) turns one stale group into a total reporting outage.
 */
export function findRejectedGroupId(err: unknown, body: ReportedPolicy): string {
	const status = errStatus(err);
	if (status < 400 || status >= 500) return "";
	const text = errText(err);
	for (const g of body.groups) {
		if (g.conversation_id && text.includes(g.conversation_id)) return g.conversation_id;
	}
	return "";
}

function withoutGroup(body: ReportedPolicy, conversationId: string): ReportedPolicy {
	return {
		...body,
		groups: body.groups.filter((g) => g.conversation_id !== conversationId),
		group_allowlist: body.group_allowlist.filter((id) => id !== conversationId),
	};
}

export interface ReconcileOptions {
	/** Push the local block directly, as requested by the one-shot report-policy command. */
	force?: boolean;
}

interface OrgPolicySync {
	tail: Promise<unknown>;
	marker?: PolicyMarker;
	bufferedEdits: ApplyAccessChange[];
	revision: number;
	reportedRevision: number;
	retryDelay: number;
	reportAfter: number;
	timer?: ReturnType<typeof setTimeout>;
}

const EDIT_BATCH_MS = 1_000;
export const ORG_SYNC_INTERVAL_MS = 5 * 60 * 1000;

export function makeReconcilePolicy(http: HttpPolicy, provider: ConfigProvider, log: Logger) {
	const orgs = new Map<string, OrgPolicySync>();
	let stopped = false;
	let endpointMissingWarned = false;

	const policyPath = (memberId: string) => http.apiPath(`/agents/${encodeURIComponent(memberId)}/policy`);
	const reportPath = (memberId: string) => http.apiPath(`/agents/${encodeURIComponent(memberId)}/reported-policy`);

	function orgState(orgId: string): OrgPolicySync {
		let sync = orgs.get(orgId);
		if (!sync) {
			sync = {
				tail: Promise.resolve(),
				bufferedEdits: [],
				revision: 0,
				reportedRevision: 0,
				retryDelay: EDIT_BATCH_MS,
				reportAfter: 0,
			};
			orgs.set(orgId, sync);
		}
		return sync;
	}

	function setAccess(org: OrgConfig, access: OrgAccess): void {
		provider.updateConfig((cfg) => {
			const saved = cfg.orgs[org.org_id];
			if (saved) saved.access = access;
		});
		org.access = access;
	}

	function schedule(org: OrgConfig, sync: OrgPolicySync, delay: number, editsOnly: boolean): void {
		if (stopped) return;
		const reportAfter = Date.now() + delay;
		if (sync.timer && sync.reportAfter <= reportAfter) return;
		clearTimeout(sync.timer);
		sync.reportAfter = reportAfter;
		sync.timer = setTimeout(() => {
			sync.timer = undefined;
			void enqueue(org, sync, {}, editsOnly);
		}, delay);
		sync.timer.unref?.();
	}

	function scheduleRetry(org: OrgConfig, sync: OrgPolicySync): void {
		schedule(org, sync, sync.retryDelay, false);
		sync.retryDelay = Math.min(sync.retryDelay * 2, ORG_SYNC_INTERVAL_MS);
	}

	function applyAccessChange(org: OrgConfig, change: ApplyAccessChange): void {
		if (stopped) return;
		const sync = orgState(org.org_id);
		if (sync.marker) {
			const access = structuredClone(org.access || {});
			change(access);
			setAccess(org, access);
		} else {
			sync.bufferedEdits.push(change);
		}
		sync.revision++;
		sync.retryDelay = EDIT_BATCH_MS;
		schedule(org, sync, EDIT_BATCH_MS, true);
	}

	async function read(orgId: string, memberId: string): Promise<ServerPolicySnapshot | undefined> {
		try {
			const snapshot = await http.getForOrg(orgId, policyPath(memberId));
			if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) throw new Error("invalid policy response");
			return snapshot as ServerPolicySnapshot;
		} catch (err) {
			if (errStatus(err) === 404 && !endpointMissingWarned) {
				endpointMissingWarned = true;
				log.warn?.(`[${orgId}] policy endpoint unavailable on this cws-core (404)`);
			} else if (errStatus(err) !== 404) {
				log.warn?.(`[${orgId}] policy read failed: ${errText(err)}`);
			}
			return undefined;
		}
	}

	async function report(
		org: OrgConfig,
		memberId: string,
		body: ReportedPolicy,
		why: string,
		canRetry: () => boolean,
	): Promise<ReportedPolicy | undefined> {
		const orgId = org.org_id;
		try {
			await http.putForOrg(orgId, reportPath(memberId), body);
			log.info?.(`[${orgId}] policy reported (${why}): dm=${body.dm_policy}/${body.dm_allowlist.length} scope=${body.group_scope} groups=${body.groups.length}`);
			return body;
		} catch (err) {
			const rejected = findRejectedGroupId(err, body);
			if (rejected && canRetry()) {
				// One inactive group should not prevent the rest of the policy from landing.
				const filtered = withoutGroup(body, rejected);
				log.warn?.(`[${orgId}] policy report rejected for group ${rejected}: ${errText(err)} — retrying without it`);
				try {
					await http.putForOrg(orgId, reportPath(memberId), filtered);
					log.info?.(`[${orgId}] policy reported (${why}) without group ${rejected}`);
					return filtered;
				} catch (retryErr) {
					log.warn?.(`[${orgId}] policy report retry failed: ${errText(retryErr)}`);
					return undefined;
				}
			}
			if (errStatus(err) !== 404 || !endpointMissingWarned) {
				if (errStatus(err) === 404) endpointMissingWarned = true;
				log.warn?.(`[${orgId}] policy report failed: ${errText(err)}`);
			}
			return undefined;
		}
	}

	async function push(org: OrgConfig, sync: OrgPolicySync, memberId: string, outcome: "seeded" | "pushed"): Promise<ReconcileOutcome> {
		const revision = sync.revision;
		const body = buildReportedPolicy(org.access);
		const accepted = await report(org, memberId, body, outcome, () => !stopped && revision === sync.revision);
		if (stopped) return "noop";
		if (!accepted) {
			// A later edit already has its own scheduled flush.
			if (revision === sync.revision) scheduleRetry(org, sync);
			return "push-failed";
		}

		const latest = await read(org.org_id, memberId);
		if (stopped) return "noop";
		sync.reportedRevision = revision;
		sync.retryDelay = EDIT_BATCH_MS;
		sync.marker = {
			fp: JSON.stringify(accepted),
			// Let the next clean tick adopt the server's pruned groups after a
			// successful fallback, as it did before event-driven reporting.
			serverUpdatedAt: accepted === body && latest ? normalizeUpdatedAt(latest.updated_at) : undefined,
		};
		return outcome;
	}

	function hasServerRow(snapshot: ServerPolicySnapshot): boolean {
		// cws-core synthesizes an empty default policy with updated_at=0 for a missing
		// row. Lists on a snapshot with no timestamp still represent existing policy.
		return normalizeUpdatedAt(snapshot.updated_at) !== 0 ||
			arr(snapshot.groups).length + arr(snapshot.group_allowlist).length + arr(snapshot.dm_allowlist).length > 0;
	}

	async function reconcile(org: OrgConfig, sync: OrgPolicySync, opts: ReconcileOptions, editsOnly: boolean): Promise<ReconcileOutcome> {
		const memberId = org.self?.member_id;
		if (!memberId) {
			if (!opts.force) scheduleRetry(org, sync);
			return "skipped:no-member-id";
		}
		if (typeof http.getForOrg !== "function" || typeof http.putForOrg !== "function") {
			if (!endpointMissingWarned) {
				endpointMissingWarned = true;
				log.warn?.(`[${org.org_id}] policy reconcile unavailable: http client has no getForOrg/putForOrg`);
			}
			return "skipped:unsupported-http";
		}
		if (opts.force) {
			const accepted = await report(org, memberId, buildReportedPolicy(org.access), "forced", () => true);
			return accepted ? "pushed" : "push-failed";
		}

		const pending = () => sync.revision !== sync.reportedRevision;
		const reportEdits = (): ReconcileOutcome | Promise<ReconcileOutcome> => {
			if (sync.timer && Date.now() < sync.reportAfter) return "noop";
			return push(org, sync, memberId, "pushed");
		};
		if (sync.marker && pending()) return reportEdits();
		if (sync.marker && (editsOnly || (sync.timer && Date.now() < sync.reportAfter))) return "noop";

		const snapshot = await read(org.org_id, memberId);
		if (stopped) return "noop";
		if (!snapshot) {
			scheduleRetry(org, sync);
			return "skipped:get-failed";
		}

		// An edit can land during a periodic GET. Keep the live policy and report it.
		if (sync.marker && pending()) return reportEdits();
		const serverUpdatedAt = normalizeUpdatedAt(snapshot.updated_at);
		const serverHasRow = hasServerRow(snapshot);
		if (!sync.marker || (serverHasRow && serverUpdatedAt !== sync.marker.serverUpdatedAt)) {
			const current = org.access || {};
			const adopted = serverHasRow ? adoptServerPolicy(snapshot, current) : structuredClone(current);
			sync.marker = { fp: accessFingerprint(adopted), serverUpdatedAt };
			for (const change of sync.bufferedEdits) change(adopted);
			sync.bufferedEdits = [];
			if (accessFingerprint(adopted) !== accessFingerprint(current)) {
				setAccess(org, adopted);
				log.info?.(`[${org.org_id}] policy applied: dm=${adopted.dmPolicy} scope=${adopted.groupPolicy} groups=${Object.keys(adopted.groups || {}).length}`);
			}
			if (pending()) return reportEdits();
			if (serverHasRow) {
				sync.retryDelay = EDIT_BATCH_MS;
				return "adopted";
			}
		}

		if (!serverHasRow) return push(org, sync, memberId, "seeded");
		if (accessFingerprint(org.access) !== sync.marker.fp) return push(org, sync, memberId, "pushed");
		sync.retryDelay = EDIT_BATCH_MS;
		return "noop";
	}

	function enqueue(org: OrgConfig, sync: OrgPolicySync, opts: ReconcileOptions, editsOnly: boolean): Promise<ReconcileOutcome> {
		const run = sync.tail.then<ReconcileOutcome>(() => stopped ? "noop" : reconcile(org, sync, opts, editsOnly))
			.catch((err): ReconcileOutcome => {
				log.warn?.(`[${org.org_id}] policy sync failed: ${errText(err)}`);
				return "push-failed";
			});
		sync.tail = run;
		return run;
	}

	function reconcilePolicy(org: OrgConfig, opts: ReconcileOptions = {}): Promise<ReconcileOutcome> {
		return enqueue(org, orgState(org.org_id), opts, false);
	}

	function stop(): void {
		stopped = true;
		for (const sync of orgs.values()) clearTimeout(sync.timer);
	}

	return Object.assign(reconcilePolicy, { applyAccessChange, stop });
}

/**
 * Start the periodic per-org sync tick: owner/self hydration followed by the policy
 * reconcile, for every enabled org.
 *
 * This wiring lives in a testable function ON PURPOSE. The defect being fixed is not a
 * wrong algorithm, it is a correct module that was never called — and "is it actually on
 * the tick" is unanswerable from a unit test of the module itself. `schedule` is
 * injectable so a test can drive one tick synchronously.
 */
export interface OrgSyncTickDeps {
	enabledOrgs: () => OrgConfig[];
	syncSelf: (orgConfig: OrgConfig) => Promise<unknown>;
	reconcilePolicy: (orgConfig: OrgConfig) => Promise<unknown>;
	/** Defaults to the real everyMs timer. */
	schedule?: (intervalMs: number, fn: () => void | Promise<void>) => () => void;
}

export function startPeriodicOrgSync(intervalMs: number, deps: OrgSyncTickDeps): () => void {
	const schedule = deps.schedule ?? everyMs;
	return schedule(intervalMs, async () => {
		for (const org of deps.enabledOrgs()) {
			await deps.syncSelf(org);
			await deps.reconcilePolicy(org);
		}
	});
}
