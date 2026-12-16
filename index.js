/**
 * Supabase for DeepSeek Harness: Host half.
 *
 * Registers:
 *  - the supabase and supabase-postgres-best-practices agent skills
 *    (vendored from supabase/agent-skills, MIT) on the skill registry;
 *  - a bounded Supabase guidance section on the system prompt;
 *  - human commands: /supabase, /supabase-auth, /supabase-connect,
 *    /supabase-review;
 *  - the supabase_status agent tool;
 *  - a tools/pre-execute guardrail that asks the user before destructive SQL,
 *    chargeable operations, and project-affecting Supabase MCP calls;
 *  - browser OAuth sign-in over local web routes (discovery, dynamic client
 *    registration, PKCE, callback, token refresh) plus personal access
 *    token support through the credential store;
 *  - automatic MCP reconnect whenever the credential changes.
 *
 * The MCP connection itself is the sibling supabase-mcp Loader row, so its
 * tools appear as mcp__supabase__*, the naming the Supabase skills expect.
 *
 * Every registration is individually guarded. Failures land in
 * .diagnostics.json next to this module and in the /supabase report.
 *
 * @module dsh-supabase
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

/** Cordis plugin name used by loader diagnostics. */
const name = "supabase";
/** Services required for this plugin to activate. */
const inject = ["commands", "skills", "systemPrompt", "tools"];

/** Env-style credential key that carries the current access token. */
const TOKEN_KEY = "SUPABASE_ACCESS_TOKEN";
/** Credential record (<scope>/<id>) holding the OAuth grant (refresh token). */
const OAUTH_RECORD = "dsh-supabase/oauth";
/** Loader entry id of the sibling MCP connection row. */
const MCP_ROW_ID = "supabase-mcp";
/** Reserved skill provider name is `runtime`; this provider uses its own. */
const PROVIDER_NAME = "supabase-plugin";
/** Standard precedence rank for packaged skill providers (BUNDLED_SKILL_RANK). */
const SKILL_RANK = 600;
/** Local route path that starts the browser sign-in. */
const AUTH_START_PATH = "/supabase/auth/start";
/** Local route path the browser returns to after signing in. */
const AUTH_CALLBACK_PATH = "/supabase/auth/callback";
/** Local route path that reports the Host origin to the settings page. */
const AUTH_WHOAMI_PATH = "/supabase/auth/whoami";
/** Local route path that signs out and revokes stored credentials. */
const AUTH_DISCONNECT_PATH = "/supabase/auth/disconnect";
/** Local route path that adjusts guardrail toggles from the settings page. */
const GUARD_SETTINGS_PATH = "/supabase/guard";
/** Pages bridge fetch through the /api channel, so routes are mirrored there. */
const API_PREFIX = "/api";
/** The hosted Supabase MCP endpoint this bundle connects to. */
const DEFAULT_MCP_URL = "https://mcp.supabase.com/mcp";

// --- Optional first-party helpers -----------------------------------------
// Profile-installed bundles normally cannot resolve the dsh installation's
// packages through Node's module resolution. When the loader does resolve
// them, use the real helpers; otherwise fall back to plain values, which the
// runtime accepts because the branded types are compile-time only.

let defineTool = (definition) => definition;
let commandDefinitionId = (value) => value;
try {
	const toolsModule = await import("@deepseek-ai/dsh-tools");
	if (typeof toolsModule.defineTool === "function") defineTool = toolsModule.defineTool;
} catch { /* fall back to identity */ }
try {
	const brandModule = await import("@deepseek-ai/dsh-commands/brand");
	if (typeof brandModule.CommandDefinitionId === "function") commandDefinitionId = brandModule.CommandDefinitionId;
} catch { /* fall back to identity */ }

/**
 * Services are resolved at call time. Activation order between rows differs
 * across Harness releases, so features needing a late service are wired
 * through ctx.inject and resolved there when the service appears.
 */
function service(ctx, name) {
	try {
		const value = ctx?.get?.(name);
		if (value !== undefined) return value;
	} catch { /* service not available */ }
	return undefined;
}

/** Registration diagnostics surfaced to the user and written to disk. */
const diagnostics = [];
function record(ok, feature, detail) {
	diagnostics.push({ feature, ok, ...(detail === undefined ? {} : { detail: String(detail) }) });
}
function flushDiagnostics() {
	void writeFile(
		fileURLToPath(new URL("./.diagnostics.json", import.meta.url)),
		JSON.stringify({ updatedAt: new Date().toISOString(), diagnostics }, null, 2)
	).catch(() => {});
}

// ---------------------------------------------------------------------------
// Skills (vendored from https://github.com/supabase/agent-skills, MIT)
// ---------------------------------------------------------------------------

const SKILLS_ROOT = new URL("./skills/", import.meta.url);

/** Skill candidates exactly as shipped in the vendored SKILL.md frontmatter. */
const CANDIDATES = [
	{
		name: "supabase",
		description: "Use when doing ANY task involving Supabase. Triggers: Supabase products (Database, Auth, Edge Functions, Realtime, Storage, Vectors, Cron, Queues); client libraries and SSR integrations (supabase-js, @supabase/ssr) in Next.js, React, SvelteKit, Astro, Remix; auth issues (login, logout, sessions, JWT, cookies, getSession, getUser, getClaims, RLS); Supabase CLI or MCP server; schema changes, migrations, declarative schemas, security audits, Postgres extensions (pg_graphql, pg_cron, pg_vector); debugging and troubleshooting errors or unexpected behavior on Supabase projects (HTTP errors, Postgres errors, RLS surprises, permission denied, schema cache issues, timeouts, Edge Function crashes, Realtime drops, Storage failures) and reading or querying logs (Logs Explorer, ClickHouse).",
		dir: "supabase"
	},
	{
		name: "supabase-postgres-best-practices",
		description: "Postgres best practices maintained by Supabase, for Postgres running anywhere. Load this skill BEFORE writing or changing anything that lives in a Postgres database: creating or altering tables and columns (including choosing column types), schema design, migrations and declarative schema files, RLS policies and the tests that verify them, indexes, triggers, database functions, queues and scheduled jobs (pg_cron, pgmq), vector/semantic search (pgvector), and restoring dumps (pg_restore) or importing data. Also load it when diagnosing slow queries, high CPU, timeouts, EXPLAIN plans, connection exhaustion, locking, bloat, or rows visible to the wrong user or tenant. This is not just a performance guide: schema, migration, security, and SQL authoring tasks need these rules too, even for a one-column change or a single query.",
		dir: "supabase-postgres-best-practices"
	}
];

/** Build the badge-style skill provider over the vendored skill directories. */
function buildSkillProvider() {
	return {
		name: PROVIDER_NAME,
		list: () => Promise.resolve(CANDIDATES.map((candidate) => ({
			name: candidate.name,
			description: candidate.description,
			invocation: { modelInvocable: true, userInvocable: true },
			provider: PROVIDER_NAME,
			source: "bundled",
			rank: SKILL_RANK,
			resourceBase: { kind: "directory", path: fileURLToPath(new URL(`./${candidate.dir}/`, SKILLS_ROOT)) },
			locator: new URL(`./${candidate.dir}/SKILL.md`, SKILLS_ROOT)
		}))),
		async get(candidate) {
			const match = CANDIDATES.find((entry) => entry.name === candidate.name);
			if (match === undefined) throw new Error(`dsh-supabase: unknown skill ${candidate.name}`);
			return {
				...candidate,
				content: await readFile(new URL(`./${match.dir}/SKILL.md`, SKILLS_ROOT), "utf8")
			};
		}
	};
}

// ---------------------------------------------------------------------------
// System prompt guidance (detail lives in the skills; this orients the model)
// ---------------------------------------------------------------------------

const GUIDANCE = `Supabase tools (mcp__supabase__*) connect to the user's Supabase projects. Load the supabase skill before Supabase work and supabase-postgres-best-practices before writing Postgres SQL or schema changes. Prefer the search_docs tool over recalling Supabase APIs from memory. Use the narrowest tool and query that answers the task: the connection may be project-scoped or read-only, and those limits are intentional. Destructive SQL, chargeable operations (create_project, create_branch), and project-affecting calls pause for user confirmation through a question dialogue or approval dialog; standard DDL such as CREATE TABLE, CREATE POLICY, ALTER TABLE ... ENABLE ROW LEVEL SECURITY, and GRANT is not treated as destructive. Never work around a confirmation or simulate its result. If a call is blocked because no confirmation channel answered, relay the remedies in the error (Settings > Supabase Safety toggles or /supabase guard) instead of retrying. Never print access tokens, service_role keys, or secret values into chat, files, or tool arguments.`;

// ---------------------------------------------------------------------------
// Guardrail: ask before risky Supabase MCP calls (the hooks equivalent)
// ---------------------------------------------------------------------------

/**
 * DML shapes that can lose data. Deliberately excludes DDL and DCL such as
 * CREATE TABLE, CREATE POLICY ... FOR UPDATE, ALTER TABLE ... ENABLE ROW LEVEL
 * SECURITY, and GRANT/REVOKE: those are standard, non-destructive statements
 * and a keyword matcher must never flag them.
 */
const DESTRUCTIVE_SQL_PATTERNS = [
	{ pattern: /\bdrop\s+(table|schema|database|function|trigger|view|index|role|user|policy|sequence|extension|type)\b/i, what: "DROP" },
	{ pattern: /\btruncate(\s+table)?\b/i, what: "TRUNCATE" },
	{ pattern: /\bdelete\s+from\b(?![^;]*\bwhere\b)/i, what: "DELETE without WHERE" },
	{ pattern: /\bupdate\b[^;]*\bset\b(?![^;]*\bwhere\b)/i, what: "UPDATE without WHERE" },
	{ pattern: /\balter\s+table\b[^;]*\bdrop\b/i, what: "ALTER TABLE ... DROP" }
];

/** Find which destructive pattern the SQL matches, if any. */
function destructiveMatch(sql) {
	return DESTRUCTIVE_SQL_PATTERNS.find((entry) => entry.pattern.test(sql));
}

/** Supabase MCP calls grouped by why they need explicit confirmation. */
const CONFIRM_CATEGORIES = {
	costly: ["create_project", "create_branch"],
	projectAffecting: [
		"pause_project", "delete_branch", "reset_branch", "merge_branch",
		"delete_notebook", "deploy_edge_function", "update_storage_config"
	]
};

/** Recursively collect every string inside a tool-arguments value. */
function collectStrings(value, out) {
	if (typeof value === "string") out.push(value);
	else if (Array.isArray(value)) for (const item of value) collectStrings(item, out);
	else if (value !== null && typeof value === "object") for (const item of Object.values(value)) collectStrings(item, out);
	return out;
}

/** Build the pre-execute ask decision for one risky call. */
function askDecision(reason, en, zh) {
	return { kind: "ask", reason, displayReason: { en, zh } };
}

// ---------------------------------------------------------------------------
// Browser OAuth (the recommended sign-in) over local web routes
// ---------------------------------------------------------------------------

/** Pending sign-in attempts, keyed by state. */
const pendingAuth = new Map();
/** Cached dynamic client registration, keyed by token endpoint. */
const registeredClients = new Map();
/** Live refresh timer, if any. */
let refreshTimer;

const base64url = (buffer) => Buffer.from(buffer).toString("base64url");

/** Discover the OAuth endpoints behind an MCP server URL (MCP authorization spec). */
async function discoverOAuth(mcpUrl, fetchFn) {
	const wellKnown = async (url) => {
		const response = await fetchFn(url, { signal: AbortSignal.timeout(10_000) });
		if (!response.ok) throw new Error(`metadata request failed (${response.status})`);
		return response.json();
	};
	let authorizationServer;
	try {
		const probe = await fetchFn(mcpUrl, { signal: AbortSignal.timeout(10_000) });
		const challenge = probe.headers.get("www-authenticate") ?? "";
		const resourceMatch = /resource_metadata="([^"]+)"/i.exec(challenge);
		if (resourceMatch !== null) {
			const resource = await wellKnown(resourceMatch[1]);
			authorizationServer = resource.authorization_servers?.[0];
		}
	} catch { /* fall through to the origin default */ }
	if (typeof authorizationServer !== "string") {
		authorizationServer = new URL(mcpUrl).origin;
	}
	for (const path of ["/.well-known/oauth-authorization-server", "/.well-known/openid-configuration"]) {
		try {
			const metadata = await wellKnown(new URL(path, authorizationServer).toString());
			if (typeof metadata.authorization_endpoint === "string" && typeof metadata.token_endpoint === "string") {
				return {
					authorizationEndpoint: metadata.authorization_endpoint,
					tokenEndpoint: metadata.token_endpoint,
					registrationEndpoint: typeof metadata.registration_endpoint === "string" ? metadata.registration_endpoint : undefined,
					revocationEndpoint: typeof metadata.revocation_endpoint === "string" ? metadata.revocation_endpoint : undefined
				};
			}
		} catch { /* try the next metadata document */ }
	}
	throw new Error("could not discover Supabase OAuth endpoints");
}

/** Register this client with the authorization server (dynamic client registration). */
async function registerClient(metadata, redirectUri, fetchFn) {
	const cached = registeredClients.get(metadata.tokenEndpoint);
	if (cached !== undefined) return cached;
	let registration = { clientId: "dsh-supabase", clientSecret: undefined, method: "none" };
	if (metadata.registrationEndpoint !== undefined) {
		const response = await fetchFn(metadata.registrationEndpoint, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				client_name: "DeepSeek Harness (dsh-supabase)",
				redirect_uris: [redirectUri],
				grant_types: ["authorization_code", "refresh_token"],
				response_types: ["code"],
				token_endpoint_auth_method: "none"
			}),
			signal: AbortSignal.timeout(10_000)
		});
		const text = await response.text();
		if (!response.ok) throw new Error(`client registration failed (${response.status}): ${text.slice(0, 300)}`);
		const body = JSON.parse(text);
		if (typeof body.client_id !== "string") throw new Error(`client registration returned no client_id: ${text.slice(0, 300)}`);
		registration = {
			clientId: body.client_id,
			// Some authorization servers issue a secret even for public clients
			// and then require it at the token endpoint. Keep it and present it.
			clientSecret: typeof body.client_secret === "string" && body.client_secret !== "" ? body.client_secret : undefined,
			method: typeof body.token_endpoint_auth_method === "string" ? body.token_endpoint_auth_method
				: (typeof body.client_secret === "string" && body.client_secret !== "" ? "client_secret_post" : "none")
		};
	}
	registeredClients.set(metadata.tokenEndpoint, registration);
	return registration;
}

/** Build the authorize URL and remember the PKCE verifier for the callback. */
async function buildAuthorizeUrl(redirectUri, fetchFn, mcpUrl) {
	const metadata = await discoverOAuth(mcpUrl, fetchFn);
	const registration = await registerClient(metadata, redirectUri, fetchFn);
	const state = base64url(randomBytes(24));
	const verifier = base64url(randomBytes(48));
	const challenge = base64url(createHash("sha256").update(verifier).digest());
	pendingAuth.set(state, { verifier, redirectUri, createdAt: Date.now() });
	for (const [key, entry] of pendingAuth) {
		if (Date.now() - entry.createdAt > 15 * 60 * 1000) pendingAuth.delete(key);
	}
	const url = new URL(metadata.authorizationEndpoint);
	url.searchParams.set("client_id", registration.clientId);
	url.searchParams.set("redirect_uri", redirectUri);
	url.searchParams.set("response_type", "code");
	url.searchParams.set("state", state);
	url.searchParams.set("code_challenge", challenge);
	url.searchParams.set("code_challenge_method", "S256");
	return { url: url.toString(), state, metadata, registration };
}

/** POST one token request with robust client authentication and body-capturing errors. */
async function tokenRequest(metadata, registration, baseParams, fetchFn, what) {
	const attempts = [{ secretInBody: registration.method !== "client_secret_basic" }];
	if (registration.clientSecret) {
		// Authorization servers that issue a secret sometimes misdeclare how to
		// present it. Try the other presentations before giving up.
		attempts.push({ secretInBody: true }, { secretInBody: false });
	}
	let lastError = `${what} failed`;
	for (const attempt of attempts) {
		const params = new URLSearchParams(baseParams);
		const headers = { "content-type": "application/x-www-form-urlencoded" };
		if (registration.clientSecret) {
			if (attempt.secretInBody) params.set("client_secret", registration.clientSecret);
			else headers.authorization = `Basic ${Buffer.from(`${registration.clientId}:${registration.clientSecret}`).toString("base64")}`;
		}
		const response = await fetchFn(metadata.tokenEndpoint, {
			method: "POST",
			headers,
			body: params.toString(),
			signal: AbortSignal.timeout(15_000)
		});
		const text = await response.text();
		if (response.ok) return JSON.parse(text);
		lastError = `${what} failed (${response.status}): ${text.slice(0, 300)}`;
		if (response.status !== 401 && response.status !== 422) break;
	}
	throw new Error(lastError);
}

/** Exchange an authorization code for tokens. */
async function exchangeCode(metadata, registration, pending, code, fetchFn) {
	return tokenRequest(metadata, registration, {
		grant_type: "authorization_code",
		code,
		redirect_uri: pending.redirectUri,
		client_id: registration.clientId,
		code_verifier: pending.verifier
	}, fetchFn, "token exchange");
}

/** Refresh an expired access token. */
async function refreshTokens(metadata, registration, refreshToken, fetchFn) {
	return tokenRequest(metadata, registration, {
		grant_type: "refresh_token",
		refresh_token: refreshToken,
		client_id: registration.clientId
	}, fetchFn, "token refresh");
}

/** Answer the browser as a page, or as JSON when a page-forward asked. */
function respond(negotiateJson, payload, title, body) {
	if (negotiateJson) {
		return Response.json(payload, {
			status: payload.ok ? 200 : 400,
			headers: { "access-control-allow-origin": "*" }
		});
	}
	return resultPage(title, body);
}

/**
 * Complete a browser sign-in: validate the one-time state, exchange the code,
 * commit the tokens, reload the MCP connection, and answer the tab. Shared by
 * the private relay listener and the web route.
 */
async function completeSignIn(ctx, request, fetchFn, log) {
	const params = new URL(request.url).searchParams;
	const wantsJson = String(request.headers?.get?.("accept") ?? "").includes("application/json");
	try {
		const errorParam = params.get("error");
		if (errorParam !== null) {
			return respond(wantsJson, { ok: false, message: `Supabase reported: ${errorParam}` },
				"Sign-in was cancelled", `Supabase reported: ${errorParam}. You can try again or paste a personal access token in Settings.`);
		}
		const state = params.get("state") ?? "";
		const pending = pendingAuth.get(state);
		pendingAuth.delete(state);
		if (pending === undefined) {
			return respond(wantsJson, { ok: false, message: "The sign-in attempt expired or was already used." },
				"Sign-in could not finish", "The sign-in attempt expired or was already used. Start again from Settings.");
		}
		const code = params.get("code");
		if (code === null) {
			return respond(wantsJson, { ok: false, message: "No authorization code arrived." },
				"Sign-in could not finish", "No authorization code arrived. Start again from Settings.");
		}
		const metadata = await discoverOAuth(process.env.SUPABASE_MCP_URL || DEFAULT_MCP_URL, fetchFn);
		const registration = await registerClient(metadata, pending.redirectUri, fetchFn);
		const tokens = await exchangeCode(metadata, registration, pending, code, fetchFn);
		if (typeof tokens.access_token !== "string") throw new Error("the token response carried no access token");
		await commitGrant(ctx, {
			refresh_token: typeof tokens.refresh_token === "string" ? tokens.refresh_token : "",
			token_url: metadata.tokenEndpoint,
			client_id: registration.clientId,
			client_secret: registration.clientSecret,
			token_auth_method: registration.method,
			expires_at: Date.now() + (tokens.expires_in ?? 3600) * 1000
		});
		await commitAccessToken(ctx, tokens.access_token);
		scheduleRefresh(ctx, tokens.expires_in, metadata, registration, fetchFn, log);
		return respond(wantsJson, { ok: true, message: "Supabase connected." },
			"Supabase connected", "You are signed in with your Supabase account. The organization you chose during sign-in decides which projects this session can reach. Close this tab and return to DeepSeek Harness.");
	} catch (error) {
		const message = `The token exchange failed: ${error instanceof Error ? error.message : String(error)}`;
		return respond(wantsJson, { ok: false, message },
			"Sign-in could not finish", `${message}. You can paste a personal access token in Settings instead.`);
	}
}

/** Minimal, self-contained result page for the browser tab. */
function resultPage(title, body) {
	return new Response(
		`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>` +
		`<style>body{font-family:system-ui,sans-serif;background:#101317;color:#e8eaed;display:flex;` +
		`align-items:center;justify-content:center;min-height:100vh;margin:0}main{max-width:420px;` +
		`padding:32px 36px;background:#1a1f26;border:1px solid #2a313a;border-radius:12px;line-height:1.6}` +
		`h1{font-size:20px;margin:0 0 10px}p{margin:0;color:#9aa4b0;font-size:14px}</style></head>` +
		`<body><main><h1>${title}</h1><p>${body}</p></main></body></html>`,
		{ status: 200, headers: { "content-type": "text/html; charset=utf-8" } }
	);
}

// ---------------------------------------------------------------------------
// Token plumbing: credential store, in-process env bridge, reconnect
// ---------------------------------------------------------------------------

/** Nudge the MCP row to reload so a rotated token or URL takes effect. */
async function reconnect(ctx) {
	const editor = service(ctx, "configEditor");
	if (editor === undefined) return "Automatic reconnect is unavailable in this profile. Reload the profile or restart DSH to apply credential changes.";
	try {
		// The installed row's id is chosen by the profile; find it by the
		// connection's own configuration, then by the known ids as fallbacks.
		let entry;
		if (typeof editor.configuration === "function") {
			for (const row of editor.configuration()) {
				const effective = { ...(row.inherited ?? {}), ...(row.override ?? {}) };
				if (effective.serverName === "supabase") {
					entry = row.entry;
					break;
				}
			}
		}
		if (entry === undefined) entry = editor.entries().find((candidate) => candidate.id === MCP_ROW_ID);
		if (entry === undefined) return "The supabase-mcp connection row is not present in this profile; reinstall the dsh-supabase bundle.";
		// Editing an ordinary config field restarts the row and re-evaluates its
		// Loader expressions. The toolCallTimeoutMs value keeps its documented
		// meaning while toggling between two valid values to force the reload.
		await editor.edit(entry, (current) => {
			const nextTimeout = current.toolCallTimeoutMs === 60001 ? 60000 : 60001;
			return { ...current, toolCallTimeoutMs: nextTimeout };
		});
		return "Supabase MCP connection reloaded. Tools appear as mcp__supabase__* shortly.";
	} catch (error) {
		return `Could not reload the Supabase MCP connection: ${error instanceof Error ? error.message : String(error)}`;
	}
}

/**
 * Commit a new access token: credential store first (the source of truth),
 * then the in-process environment bridge the MCP row's Loader expression
 * reads, then a reconnect.
 */
async function commitAccessToken(ctx, accessToken) {
	const credentials = service(ctx, "credentials");
	if (credentials !== undefined) {
		await credentials.set(TOKEN_KEY, accessToken);
	}
	process.env[TOKEN_KEY] = accessToken;
	return reconnect(ctx);
}

/** Store the OAuth grant record used for later refreshes. */
async function commitGrant(ctx, payload) {
	const credentials = service(ctx, "credentials");
	if (credentials === undefined) return;
	await credentials.modifyRecord(OAUTH_RECORD, async () => ({ kind: "grant", payload }));
}

/** Schedule a proactive token refresh before the access token expires. */
function scheduleRefresh(ctx, expiresIn, metadata, registration, fetchFn, log) {
	if (refreshTimer !== undefined) clearTimeout(refreshTimer);
	if (typeof expiresIn !== "number" || expiresIn <= 0) return;
	const delay = Math.max(30_000, expiresIn * 1000 * 0.75);
	refreshTimer = setTimeout(() => {
		void (async () => {
			try {
				const credentials = service(ctx, "credentials");
				const record = await credentials?.readRecord(OAUTH_RECORD);
				const payload = record?.payload ?? {};
				const refreshToken = payload.refresh_token;
				if (typeof refreshToken !== "string") return;
				const effective = {
					clientId: payload.client_id ?? registration.clientId,
					clientSecret: payload.client_secret ?? registration.clientSecret,
					method: payload.token_auth_method ?? registration.method
				};
				const tokens = await refreshTokens(metadata, effective, refreshToken, fetchFn);
				if (typeof tokens.access_token === "string") {
					await commitGrant(ctx, {
						refresh_token: typeof tokens.refresh_token === "string" ? tokens.refresh_token : refreshToken,
						token_url: metadata.tokenEndpoint,
						client_id: effective.clientId,
						client_secret: effective.clientSecret,
						token_auth_method: effective.method,
						expires_at: Date.now() + (tokens.expires_in ?? 3600) * 1000
					});
					await commitAccessToken(ctx, tokens.access_token);
					scheduleRefresh(ctx, tokens.expires_in, metadata, effective, fetchFn, log);
				}
			} catch (error) {
				log(`Supabase token refresh failed: ${error instanceof Error ? error.message : String(error)}`);
			}
		})();
	}, delay);
	// A refresh timer must never keep a process alive on its own.
	if (typeof refreshTimer.unref === "function") refreshTimer.unref();
}

// ---------------------------------------------------------------------------
// Human commands and status
// ---------------------------------------------------------------------------

const REVIEW_CHECKLIST = `Supabase security review checklist (run before shipping schema, auth, RLS, views, storage, or user-data changes):
1. RLS is enabled on every table in exposed schemas (public by default), with policies that match the access model instead of blanket auth.uid() copies.
2. No authorization decision reads user_metadata / raw_user_meta_data; use app_metadata.
3. Views use WITH (security_invoker = true) (Postgres 15+), or are otherwise protected from RLS bypass.
4. UPDATE policies have both USING and WITH CHECK; auth.role() is not used (deprecated); TO authenticated is combined with an ownership predicate (no BOLA/IDOR).
5. SECURITY DEFINER functions are justified, live outside exposed schemas where possible, and check auth.uid() in the body; supabase db advisors or MCP get_advisors run clean.
6. service_role or secret keys appear nowhere in public clients (watch NEXT_PUBLIC_* in Next.js); Management API, CLI, and MCP use scoped personal access tokens.
7. Deleting a user is followed by session and token invalidation where the app needs strict guarantees.
8. Storage upserts grant INSERT + SELECT + UPDATE; public grants come with RLS.
9. Package installs pin versions and commit lockfiles.`;

/**
 * The integration state as plain facts. One source for the /supabase report,
 * the whoami route the settings page polls, and the disconnect flow.
 * tokenConfigured is three-state: true (confirmed), false (confirmed missing),
 * or null (unconfirmed read). The three are never conflated.
 */
async function connectionSnapshot(ctx, config) {
	const credentials = service(ctx, "credentials");
	let tokenConfigured = null;
	let tokenSource;
	if (credentials !== undefined) {
		try {
			const info = await credentials.describe(TOKEN_KEY);
			if (info !== undefined && typeof info.configured === "boolean") {
				tokenConfigured = info.configured;
				tokenSource = info.source;
			}
		} catch { /* leave the read unconfirmed */ }
		if (tokenConfigured === null && process.env[TOKEN_KEY]) {
			tokenConfigured = true;
			tokenSource = "environment";
		}
	}
	let authMethod = "none";
	let hasGrant = false;
	try {
		const record = await credentials?.readRecord(OAUTH_RECORD);
		if (record?.payload?.refresh_token !== undefined) {
			hasGrant = true;
			authMethod = "browser sign-in (Supabase account)";
		} else if (tokenConfigured === true) {
			authMethod = "personal access token";
		}
	} catch { /* keep the fallback */ }
	let toolsCount = 0;
	try {
		toolsCount = ctx.tools.definitions().filter((definition) => typeof definition.name === "string" && definition.name.startsWith("mcp__supabase__")).length;
	} catch { /* keep zero */ }
	return {
		tokenConfigured,
		tokenSource,
		authMethod,
		hasGrant,
		toolsCount,
		toolsReady: toolsCount > 0,
		endpoint: process.env.SUPABASE_MCP_URL || DEFAULT_MCP_URL,
		guardrails: {
			confirmDestructiveSql: config.confirmDestructiveSql,
			confirmCostlyOperations: config.confirmCostlyOperations,
			confirmProjectAffecting: config.confirmProjectAffecting
		},
		features: diagnostics.filter((entry) => !entry.ok).map((entry) => entry.feature),
		origin: safeOrigin(ctx) ?? null
	};
}

/** Report the integration status as one bounded human-readable block. */
async function statusText(ctx, config) {
	const snapshot = await connectionSnapshot(ctx, config);
	const tokenState = snapshot.tokenConfigured === true
		? `configured (${snapshot.tokenSource ?? "stored"})`
		: snapshot.tokenConfigured === false ? "not configured" : "unknown (status read unavailable)";
	const toolsState = snapshot.toolsReady ? `${snapshot.toolsCount} ready (mcp__supabase__*)` : "none yet (they appear once the connection authenticates)";
	return [
		"Supabase integration status",
		`- Access token: ${tokenState}`,
		`- Sign-in method: ${snapshot.authMethod}`,
		`- MCP endpoint: ${snapshot.endpoint}`,
		`- MCP tools: ${toolsState}`,
		"- Skills: supabase, supabase-postgres-best-practices",
		`- Guardrails: destructive SQL ${snapshot.guardrails.confirmDestructiveSql ? "asks" : "off"}; chargeable operations ${snapshot.guardrails.confirmCostlyOperations ? "asks" : "off"}; project-affecting operations ${snapshot.guardrails.confirmProjectAffecting ? "asks" : "off"}`,
		snapshot.features.length === 0 ? "- Features: all registered" : `- Features: ${snapshot.features.length} failed (${snapshot.features.join(", ")})`,
		snapshot.toolsReady
			? "Next step: ask the agent something, for example: What tables are in my database?"
			: snapshot.tokenConfigured === true
				? "Next step: run /supabase-connect to reload the connection, then ask the agent to list your tables."
				: `Next step: open Settings > Supabase and click "Connect Supabase account", or paste a scoped personal access token.${snapshot.origin === null ? "" : ` Browser sign-in link: ${snapshot.origin}${AUTH_START_PATH}`}`
	].join("\n");
}

/**
 * Persist guardrail toggles to this plugin's own Loader row. Editing an
 * ordinary config field rebuilds the plugin with the new values immediately.
 */
async function setGuardToggles(ctx, updates) {
	const editor = service(ctx, "configEditor");
	const entry = ctx.fiber?.entry;
	if (editor === undefined || entry === undefined) {
		return "Guardrail settings cannot be saved in this profile. Edit the supabase row configuration manually instead.";
	}
	try {
		await editor.edit(entry, (current) => ({ ...current, ...updates }));
		return `Saved: ${Object.entries(updates).map(([key, value]) => `${key}=${value}`).join(", ")}. The change applies immediately.`;
	} catch (error) {
		return `Could not save guardrail settings: ${error instanceof Error ? error.message : String(error)}`;
	}
}

/** Parse "/supabase-guard ..." into a config update, a status reply, or usage. */
async function guardCommand(ctx, config, rawInput) {
	const arg = String(rawInput ?? "").trim().toLowerCase();
	const current = {
		destructive: config.confirmDestructiveSql !== false,
		costly: config.confirmCostlyOperations !== false,
		project: config.confirmProjectAffecting !== false
	};
	const words = arg.split(/\s+/).filter(Boolean);
	if (arg === "" || words[0] === "status") {
		return {
			kind: "success",
			text: `Supabase guardrails: destructive SQL ${current.destructive ? "asks" : "off"}; chargeable operations ${current.costly ? "asks" : "off"}; project-affecting operations ${current.project ? "asks" : "off"}.\nUsage: /supabase guard destructive|costly|project|all on|off (the same works as /supabase-guard, and on Settings > Supabase). Risky calls ask for confirmation through the session's question dialogue where possible; switch a category off to let those calls through without asking.`
		};
	}
	const toggle = (word) => (word === "on" ? true : word === "off" ? false : undefined);
	let updates;
	if (words[0] === "all") {
		const value = toggle(words[1]);
		if (value === undefined) return { kind: "error", text: "Usage: /supabase-guard all on|off" };
		updates = { confirmDestructiveSql: value, confirmCostlyOperations: value, confirmProjectAffecting: value };
	} else if (words[0] === "destructive" || words[0] === "costly" || words[0] === "project") {
		const value = toggle(words[1]);
		if (value === undefined) return { kind: "error", text: `Usage: /supabase-guard ${words[0]} on|off` };
		const key = words[0] === "destructive" ? "confirmDestructiveSql" : words[0] === "costly" ? "confirmCostlyOperations" : "confirmProjectAffecting";
		updates = { [key]: value };
	} else {
		return { kind: "error", text: "Usage: /supabase-guard status, or destructive|costly|project|all on|off" };
	}
	return { kind: "success", text: await setGuardToggles(ctx, updates) };
}

/** Best-effort RFC 7009 token revocation; local cleanup happens regardless. */
async function revokeGrant(ctx, fetchFn, log) {
	try {
		const record = await service(ctx, "credentials")?.readRecord(OAUTH_RECORD);
		const payload = record?.payload ?? {};
		const token = payload.refresh_token || process.env[TOKEN_KEY];
		if (payload.token_url && token) {
			const registration = {
				clientId: payload.client_id ?? "dsh-supabase",
				clientSecret: payload.client_secret,
				method: payload.token_auth_method ?? (payload.client_secret ? "client_secret_post" : "none")
			};
			const params = new URLSearchParams({ token, client_id: registration.clientId });
			const headers = { "content-type": "application/x-www-form-urlencoded" };
			if (registration.clientSecret) {
				if (registration.method === "client_secret_basic") headers.authorization = `Basic ${Buffer.from(`${registration.clientId}:${registration.clientSecret}`).toString("base64")}`;
				else params.set("client_secret", registration.clientSecret);
			}
			const revocationUrl = payload.revocation_url ?? payload.token_url;
			const response = await fetchFn(revocationUrl, { method: "POST", headers, body: params.toString(), signal: AbortSignal.timeout(10_000) });
			if (!response.ok) log(`token revocation returned ${response.status}; local sign-out continues`);
		}
	} catch (error) {
		log(`token revocation failed; local sign-out continues: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/**
 * Sign out completely: revoke server-side (best effort), delete the grant and
 * the token, clear the env bridge and refresh timer, and reload the connection
 * so the MCP tools drop out.
 */
async function disconnect(ctx, fetchFn, log) {
	await revokeGrant(ctx, fetchFn, log);
	const credentials = service(ctx, "credentials");
	if (credentials !== undefined) {
		try { await credentials.deleteRecord(OAUTH_RECORD); } catch { /* already gone */ }
		try { await credentials.unset(TOKEN_KEY); } catch { /* already gone */ }
	}
	delete process.env[TOKEN_KEY];
	if (refreshTimer !== undefined) {
		clearTimeout(refreshTimer);
		refreshTimer = undefined;
	}
	registeredClients.clear();
	const reload = await reconnect(ctx);
	return `Supabase disconnected. Stored tokens are removed and the sign-in is revoked where the server allowed it. The MCP tools are being unloaded. ${reload}`;
}

/** The web GUI origin, when the listener is up. */
function safeOrigin(ctx) {
	try {
		const webServer = service(ctx, "webServer");
		return webServer?.getOrigin?.();
	} catch {
		return undefined;
	}
}

// ---------------------------------------------------------------------------
// Plugin entry
// ---------------------------------------------------------------------------

/**
 * Register Supabase skills, guidance, commands, guardrails, auth routes, and
 * the token watch on the composed Harness.
 * @param ctx - composed context carrying the registries this plugin uses.
 * @param config - the Loader row config (guardrail toggles).
 */
function apply(ctx, config) {
	const toggles = {
		confirmDestructiveSql: config?.confirmDestructiveSql !== false,
		confirmCostlyOperations: config?.confirmCostlyOperations !== false,
		confirmProjectAffecting: config?.confirmProjectAffecting !== false
	};
	const log = (message) => console.error(`[dsh-supabase] ${message}`);
	const fetchFn = (...args) => globalThis.fetch(...args);
	// Instance-local: every plugin activation owns its own relay, so two live
	// generations (a hot-reinstall window) can never cross-wire their flows.
	let oauthRelayUrl;
	const mcpUrl = () => process.env.SUPABASE_MCP_URL || DEFAULT_MCP_URL;

	// Presence-scoped service refs: they re-check the live service at call time,
	// so a service that is absent now is honored even if it appeared earlier.
	let userQuestionsRef = () => undefined;
	let approvalRef = () => undefined;
	ctx.inject(["userQuestions"], (scope) => {
		userQuestionsRef = () => scope.userQuestions ?? scope.get?.("userQuestions");
	});
	ctx.inject(["approval"], (scope) => {
		approvalRef = () => scope.approval ?? scope.get?.("approval");
	});
	ctx.effect(function* () {
		// --- Skills -----------------------------------------------------------
		try {
			yield ctx.skills.registerProvider(() => buildSkillProvider());
			record(true, "skills");
		} catch (error) {
			record(false, "skills", error instanceof Error ? error.message : error);
		}

		// --- System prompt guidance ------------------------------------------
		try {
			yield ctx.systemPrompt.section({ name: "supabase:guidance", order: 9000, text: GUIDANCE });
			record(true, "prompt-section");
		} catch (error) {
			record(false, "prompt-section", error instanceof Error ? error.message : error);
		}

		// --- Guardrail: confirm risky Supabase MCP calls ---------------------
		try {
			yield ctx.on("tools/pre-execute", async (exec, next) => {
				if (typeof exec.name !== "string" || !exec.name.startsWith("mcp__supabase__")) return next();
				const tool = exec.name.slice("mcp__supabase__".length);
				// An ask is only usable when some channel can surface it: the
				// question dialogue (always) or an approval prompt (which needs
				// both the approval service and a policy that can prompt).
				const userQuestions = userQuestionsRef();
				const canPromptApproval = (() => {
					try {
						const approval = approvalRef();
						if (approval === undefined) return false;
						const policy = approval.overrideOf?.(exec.agent?.session);
						return policy !== "never";
					} catch {
						return false;
					}
				})();
				const canAsk = userQuestions !== undefined || canPromptApproval;
				const blocked = (reason) => ({
					kind: "deny",
					reason: `${reason}. No confirmation channel answered, so this call is blocked instead of silently approved. Remedies: the Safety toggles on Settings > Supabase, the chat command /supabase guard destructive off (or costly/project), or a session where approval prompts are enabled. The tool body was not executed.`,
					info: {
						name: "SupabaseGuardConfirmationUnavailable",
						code: "SUPABASE_GUARD_CONFIRMATION_UNAVAILABLE"
					}
				});
				const toggleKeys = {
					destructive: "confirmDestructiveSql",
					costly: "confirmCostlyOperations",
					project: "confirmProjectAffecting"
				};
				const confirm = async (category, reason, en, zh) => {
					if (canPromptApproval) return askDecision(reason, en, zh);
					if (userQuestions !== undefined && exec.agent !== undefined) {
						try {
							const answer = await userQuestions.ask({
								questions: [{
									id: "supabase-guard",
									question: en,
									header: "Confirm",
									options: [
										{ label: "Yes, proceed", description: "Run this Supabase operation now." },
										{ label: "Yes, and stop asking for this", description: "Run it and switch this kind of confirmation off in the plugin settings." },
										{ label: "No, cancel", description: "Do not run it." }
									]
								}],
								agent: exec.agent,
								signal: exec.signal
							});
							const item = (answer?.answers ?? []).find((entry) => entry.id === "supabase-guard")
								?? (answer?.answers ?? [])[0];
							const chosen = (item?.selected ?? [])[0];
							if (typeof chosen === "string" && chosen.startsWith("Yes")) {
								if (chosen.includes("stop asking")) {
									// Immediate in-session effect plus a persisted setting.
									// The config write restarts this plugin, so it waits one
									// tick until the dispatch that is asking has settled.
									const key = toggleKeys[category];
									if (key !== undefined) {
										toggles[key] = false;
										setTimeout(() => {
											void setGuardToggles(ctx, { [key]: false }).catch(() => {});
										}, 0);
									}
								}
								return next();
							}
							return {
								kind: "deny",
								reason: `The user did not approve ${exec.name} (${reason}). The tool body was not executed.`,
								info: { name: "SupabaseGuardDeclined", code: "SUPABASE_GUARD_DECLINED" }
							};
						} catch (error) {
							if (exec.signal?.aborted) return { kind: "cancel" };
							return blocked(`${reason} (the confirmation dialogue failed: ${error instanceof Error ? error.message : String(error)})`);
						}
					}
					return blocked(reason);
				};
				if (tool === "execute_sql" || tool === "apply_migration") {
					if (!toggles.confirmDestructiveSql) return next();
					const sql = collectStrings(exec.arguments ?? {}, []).join("\n");
					const match = destructiveMatch(sql);
					if (match !== undefined) {
						return await confirm(
							"destructive",
							`${exec.name} contains destructive SQL (${match.what})`,
							`${exec.name} contains destructive SQL (${match.what}). Confirm to run it against the database.`,
							`${exec.name} 包含破坏性 SQL（${match.what}）。确认后才会对数据库执行。`
						);
					}
					return next();
				}
				if (CONFIRM_CATEGORIES.costly.includes(tool)) {
					if (!toggles.confirmCostlyOperations) return next();
					return await confirm(
						"costly",
						`${exec.name} creates billable Supabase resources`,
						`${exec.name} creates billable Supabase resources. Confirm to proceed (charges may apply).`,
						`${exec.name} 会创建计费的 Supabase 资源。确认后才会继续（可能产生费用）。`
					);
				}
				if (CONFIRM_CATEGORIES.projectAffecting.includes(tool)) {
					if (!toggles.confirmProjectAffecting) return next();
					return await confirm(
						"project",
						`${exec.name} changes or affects an existing Supabase project`,
						`${exec.name} changes or affects an existing Supabase project (deploys, branch operations, pauses, or deletions). Confirm to proceed.`,
						`${exec.name} 会更改或影响现有 Supabase 项目（部署、分支操作、暂停或删除）。确认后才会继续。`
					);
				}
				return next();
			});
			record(true, "guardrail");
		} catch (error) {
			record(false, "guardrail", error instanceof Error ? error.message : error);
		}

		// --- Browser OAuth routes -------------------------------------------
		// webServer can activate after this row (activation order differs
		// across Harness releases), so wire the routes whenever it appears.
		ctx.inject(["webServer"], (scope) => {
		scope.effect(function* () {
		try {
			const webServer = service(ctx, "webServer");
			if (webServer === undefined) throw new Error("webServer service unavailable in this profile");
			// Publish the real sign-in URL into the page boot data. Shells that
			// do not serve the UI over http (window.location.origin is unusable
			// there) still receive it through the index injection table.
			// webserver/* events follow the WebServer's isolation; this
			// listener opts out with global so it receives them from any tree.
			const publishOrigin = (table) => {
				const origin = safeOrigin(ctx);
				if (origin === undefined) return;
				table.push({ kind: "global", name: "__DSH_SUPABASE__", value: { authStartUrl: `${origin}${AUTH_START_PATH}` } });
			};
			try {
				yield ctx.on("webserver/index-inject", publishOrigin, { global: true });
			} catch {
				yield ctx.on("webserver/index-inject", publishOrigin);
			}
			// The whoami route lets any shell discover the real Host origin, and
			// every route is mirrored under /api so page-side fetch can reach it
			// through the shell's fetch bridge.
			const routes = [
				{
					path: AUTH_WHOAMI_PATH,
					// Status endpoint for the authenticated settings page.
					auth: "required",
					resource: async () => {
						const snapshot = await connectionSnapshot(ctx, toggles);
						return Response.json({
							authStartUrl: snapshot.origin === null ? "" : `${snapshot.origin}${AUTH_START_PATH}`,
							origin: snapshot.origin ?? "",
							tokenConfigured: snapshot.tokenConfigured,
							tokenSource: snapshot.tokenSource ?? null,
							authMethod: snapshot.authMethod,
							toolsCount: snapshot.toolsCount,
							toolsReady: snapshot.toolsReady,
							guardrails: snapshot.guardrails
						}, { headers: { "access-control-allow-origin": "*" } });
					}
				},
				{
					path: AUTH_DISCONNECT_PATH,
					// Mutating, so it stays behind the GUI session.
					auth: "required",
					resource: async (request) => {
						const confirm = new URL(request.url).searchParams.get("confirm");
						if (confirm !== "1") {
							return resultPage("Confirm sign-out", "This link signs you out of Supabase and removes stored tokens. Start it from the Supabase settings page so the confirmation is intentional.");
						}
						const text = await disconnect(ctx, fetchFn, log);
						return resultPage("Supabase disconnected", "Your Supabase sign-in is revoked and the stored tokens are removed. The MCP tools are unloading. You can close this tab and sign in again any time.");
					}
				},
				{
					path: GUARD_SETTINGS_PATH,
					// Mutating, so it stays behind the GUI session.
					auth: "required",
					resource: async (request) => {
						const params = new URL(request.url).searchParams;
						if (params.get("confirm") !== "1") {
							return resultPage("Confirm guardrail change", "This link changes the Supabase safety confirmations. Start it from the Supabase settings page so the change is intentional.");
						}
						const parse = (name) => {
							const value = params.get(name);
							if (value === "on") return true;
							if (value === "off") return false;
							return undefined;
						};
						const updates = {};
						const destructive = parse("destructive");
						const costly = parse("costly");
						const project = parse("project");
						const all = parse("all");
						if (all !== undefined) {
							updates.confirmDestructiveSql = all;
							updates.confirmCostlyOperations = all;
							updates.confirmProjectAffecting = all;
						}
						if (destructive !== undefined) updates.confirmDestructiveSql = destructive;
						if (costly !== undefined) updates.confirmCostlyOperations = costly;
						if (project !== undefined) updates.confirmProjectAffecting = project;
						if (Object.keys(updates).length === 0) {
							return resultPage("Nothing changed", "No guardrail setting was provided.");
						}
						const text = await setGuardToggles(ctx, updates);
						return resultPage("Guardrail settings saved", `${text} You can close this tab.`);
					}
				},
				{
					path: AUTH_START_PATH,
					// Login endpoints stay anonymous so the flow works from any
					// browser, per the route admission upgrade guide.
					auth: "anonymous",
					resource: async () => {
						try {
							// The private relay listener is the primary return path: the
							// webserver's trust fence refuses cross-site redirects, and an
							// OAuth return from supabase.com is always cross-site. The
							// webserver route remains as a same-origin fallback.
							const redirectUri = oauthRelayUrl ?? `${safeOrigin(ctx)}${AUTH_CALLBACK_PATH}`;
							const { url } = await buildAuthorizeUrl(redirectUri, fetchFn, mcpUrl());
							return new Response(null, { status: 302, headers: { location: url } });
						} catch (error) {
							return resultPage("Sign-in could not start", `Could not reach Supabase sign-in: ${error instanceof Error ? error.message : String(error)}. You can paste a personal access token in Settings instead.`);
						}
					}
				},
				{
					path: AUTH_CALLBACK_PATH,
					// Login endpoint: the browser returns from supabase.com and
					// may not carry the GUI session cookie. The private relay
					// listener is the primary return path (the webserver's
					// trust fence refuses cross-site redirects); this route
					// remains for same-origin page forwards.
					auth: "anonymous",
					resource: (request) => completeSignIn(ctx, request, fetchFn, log)
				}
			];
			for (const route of routes) {
				yield webServer.register({ kind: "exact", path: route.path, resource: route.resource, auth: route.auth });
				yield webServer.register({ kind: "exact", path: `${API_PREFIX}${route.path}`, resource: route.resource, auth: route.auth });
			}
			record(true, "auth-routes");
		} catch (error) {
			record(false, "auth-routes", error instanceof Error ? error.message : error);
		}
		flushDiagnostics();
		}, "dsh-supabase routes");
		});

		// --- Commands --------------------------------------------------------
		const handler = (fn) => async (invocation) => {
			try {
				return await fn(invocation);
			} catch (error) {
				return { kind: "error", text: `Supabase command failed: ${error instanceof Error ? error.message : String(error)}` };
			}
		};
		const commands = [
			{
				name: "supabase",
				description: "Show Supabase status, or manage guardrails: /supabase guard status|destructive|costly|project|all on|off",
				handler: handler(async (invocation) => {
					const raw = String(invocation.rawInput ?? "").trim();
					if (raw.toLowerCase().startsWith("guard")) {
						return guardCommand(ctx, toggles, raw.slice("guard".length));
					}
					if (raw !== "") {
						return { kind: "error", text: "Usage: /supabase (status), or /supabase guard status|destructive|costly|project|all on|off" };
					}
					return { kind: "success", text: await statusText(ctx, toggles) };
				})
			},
			{
				name: "supabase-auth",
				description: "Get the browser link to connect your Supabase account",
				handler: handler(async () => {
					const origin = safeOrigin(ctx);
					if (origin === undefined) return { kind: "error", text: "The web GUI is not running in this profile, so browser sign-in is unavailable. Paste a personal access token in Settings instead." };
					return { kind: "success", text: `Open this link to sign in to Supabase in your browser (the organization you choose there decides which projects this session can reach):\n${origin}${AUTH_START_PATH}\n\nPrefer a token? Paste a scoped personal access token in Settings > Supabase.` };
				})
			},
			{
				name: "supabase-connect",
				description: "Reload the Supabase MCP connection after signing in or setting a token",
				handler: handler(async () => {
					const status = await statusText(ctx, toggles);
					const reload = await reconnect(ctx);
					return { kind: "success", text: `${status}\n\n${reload}` };
				})
			},
			{
				name: "supabase-disconnect",
				description: "Sign out of Supabase, revoke the sign-in, and remove stored tokens",
				handler: handler(async () => ({ kind: "success", text: await disconnect(ctx, fetchFn, log) }))
			},
			{
				name: "supabase-guard",
				description: "Show or change the Supabase safety confirmations (status, destructive|costly|project|all on|off)",
				handler: handler(async (invocation) => guardCommand(ctx, toggles, invocation.rawInput))
			},
			{
				name: "supabase-review",
				description: "Show the Supabase security review checklist",
				handler: handler(async () => ({ kind: "success", text: REVIEW_CHECKLIST }))
			}
		];
		for (const command of commands) {
			try {
				yield ctx.commands.register({
					// Each definition carries its own plugin-namespaced identity;
					// the client catalog resolves aliases by definition id.
					definitionId: commandDefinitionId(`dsh-supabase/${command.name}`),
					name: command.name,
					description: command.description,
					handler: command.handler
				});
				record(true, `command:${command.name}`);
			} catch (error) {
				record(false, `command:${command.name}`, error instanceof Error ? error.message : error);
			}
		}

		// --- Agent tool (user-only authority stays out of the tool set) -------
		try {
			yield ctx.tools.register(defineTool({
				name: "supabase_status",
				description: "Report the Supabase integration status: access-token state, MCP endpoint, skills, and safety guard settings.",
				parameters: {},
				output: {
					schema: {
						type: "object",
						additionalProperties: false,
						required: ["status"],
						properties: {
							status: { type: "string", description: "Human-readable integration status." }
						}
					},
					render: (_args, value) => [{ type: "text", text: value.status }]
				},
				async execute(_args, exec) {
					if (exec.agent === undefined) throw new Error("supabase_status requires an agent Session");
					return { status: await statusText(ctx, toggles) };
				}
			}));
			record(true, "tool:supabase_status");
		} catch (error) {
			record(false, "tool:supabase_status", error instanceof Error ? error.message : error);
		}

		// --- Credential watch and hydration, wired when credentials appear ---
		ctx.inject(["credentials"], (scope) => {
		scope.effect(function* () {
		try {
			const credentials = service(ctx, "credentials");
			if (credentials !== undefined) {
				yield ctx.on("credentials/reference-updated", (ref) => {
					if (String(ref) !== TOKEN_KEY) return;
					void (async () => {
						try {
							const hit = await credentials.resolve(TOKEN_KEY);
							if (hit?.value) process.env[TOKEN_KEY] = hit.value;
							else delete process.env[TOKEN_KEY];
							await reconnect(ctx);
						} catch (error) {
							log(`credential update handling failed: ${error instanceof Error ? error.message : String(error)}`);
						}
					})();
				});
				record(true, "credential-watch");
			} else {
				record(false, "credential-watch", "credentials service unavailable");
			}
		} catch (error) {
			record(false, "credential-watch", error instanceof Error ? error.message : error);
		}

		// --- Hydrate the env bridge from the store, then refresh if stale ----
		try {
			const credentials = service(ctx, "credentials");
			if (credentials !== undefined) {
				void (async () => {
					try {
						const hit = await credentials.resolve(TOKEN_KEY);
						if (hit?.value && !process.env[TOKEN_KEY]) process.env[TOKEN_KEY] = hit.value;
						const record = await credentials.readRecord(OAUTH_RECORD);
						const payload = record?.payload ?? {};
						const registration = {
							clientId: payload.client_id ?? "dsh-supabase",
							clientSecret: payload.client_secret,
							method: payload.token_auth_method ?? (payload.client_secret ? "client_secret_post" : "none")
						};
						if (payload.refresh_token && payload.token_url && Date.now() > (payload.expires_at ?? 0) - 5 * 60 * 1000) {
							const metadata = { tokenEndpoint: payload.token_url, authorizationEndpoint: "", registrationEndpoint: undefined };
							const tokens = await refreshTokens(metadata, registration, payload.refresh_token, fetchFn);
							if (typeof tokens.access_token === "string") {
								await commitGrant(ctx, {
									refresh_token: typeof tokens.refresh_token === "string" ? tokens.refresh_token : payload.refresh_token,
									token_url: payload.token_url,
									client_id: registration.clientId,
									client_secret: registration.clientSecret,
									token_auth_method: registration.method,
									expires_at: Date.now() + (tokens.expires_in ?? 3600) * 1000
								});
								await commitAccessToken(ctx, tokens.access_token);
								scheduleRefresh(ctx, tokens.expires_in, metadata, registration, fetchFn, log);
							}
						} else if (payload.refresh_token) {
							scheduleRefresh(ctx, Math.max(0, ((payload.expires_at ?? 0) - Date.now()) / 1000), { tokenEndpoint: payload.token_url ?? "", authorizationEndpoint: "", registrationEndpoint: undefined }, registration, fetchFn, log);
						}
					} catch (error) {
						log(`startup token hydration failed: ${error instanceof Error ? error.message : String(error)}`);
					}
				})();
				record(true, "token-hydration");
			} else {
				record(false, "token-hydration", "credentials service unavailable");
			}
		} catch (error) {
			record(false, "token-hydration", error instanceof Error ? error.message : error);
		}
		flushDiagnostics();
		}, "dsh-supabase credentials");
		});

		// --- OAuth relay: a private loopback listener for the browser return ---
		// The webserver's request-trust fence refuses any cross-site request
		// (Sec-Fetch-Site: cross-site), which is exactly what an OAuth redirect
		// from supabase.com is. This tiny listener sits outside that surface,
		// binds loopback only, accepts one GET, validates the one-time state,
		// and hands the code to the same sign-in completion the web route uses.
		try {
			let relayDisposed = false;
			let relayRebinds = 0;
			let server;
			const bindRelay = () => {
			server = createServer((req, res) => {
				void (async () => {
					try {
						const request = new Request(new URL(req.url ?? "/", "http://127.0.0.1"), {
							headers: { accept: String(req.headers.accept ?? "") }
						});
						const response = await completeSignIn(ctx, request, fetchFn, log);
						const body = Buffer.from(await response.arrayBuffer());
						res.writeHead(response.status, {
							"content-type": response.headers.get("content-type") ?? "text/html; charset=utf-8"
						});
						res.end(body);
					} catch {
						res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
						res.end("Supabase sign-in relay error.");
					}
				})();
			});
			server.on("error", (error) => {
				record(false, "oauth-relay", error instanceof Error ? error.message : error);
				flushDiagnostics();
			});
			server.on("close", () => {
				if (relayDisposed) return;
				// A dead relay turns every sign-in into a refused connection, so
				// record the event and rebind on a fresh port.
				record(false, "oauth-relay-closed", "listener closed unexpectedly");
				flushDiagnostics();
				if (relayRebinds < 3) {
					relayRebinds += 1;
					oauthRelayUrl = undefined;
					bindRelay();
				}
			});
			server.listen(0, "127.0.0.1", () => {
				const address = server.address();
				if (address !== null && typeof address === "object") {
					oauthRelayUrl = `http://127.0.0.1:${String(address.port)}${AUTH_CALLBACK_PATH}`;
					record(true, "oauth-relay", oauthRelayUrl);
					flushDiagnostics();
				}
			});
			};
			bindRelay();
			yield () => {
				relayDisposed = true;
				try {
					server?.close();
				} catch { /* already closed */ }
				oauthRelayUrl = undefined;
			};
		} catch (error) {
			record(false, "oauth-relay", error instanceof Error ? error.message : error);
		}

		// Late-service refs for the guards are wired above at activation.
		flushDiagnostics();
		yield () => {
			if (refreshTimer !== undefined) clearTimeout(refreshTimer);
			// A pending reconnect nudge must not fire into a disposed context:
			// its config edit would restart whatever is running now.
			if (staleTimer !== undefined) {
				clearTimeout(staleTimer);
				staleTimer = undefined;
			}
		};
	}, "dsh-supabase lifecycle");
}

export { apply, inject, name };
