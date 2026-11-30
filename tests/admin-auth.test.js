import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { once } from "node:events";
import { createApp } from "../src/app.js";

async function fixture(overrides = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "dclaw-admin-auth-"));
  const context = createApp({
    databasePath: path.join(directory, "test.sqlite"),
    agentTimeoutMs: 5000,
    deliveryMaxAttempts: 1,
    credentialEncryptionKey: "admin-auth-test-key",
    wechatSessionTtlDays: 30,
    adminAuthRequired: true,
    platformAdminPassword: "platform-password",
    adminSessionTtlHours: 12,
    ...overrides
  });
  const server = context.app.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    ...context,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    async close() {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      context.db.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  };
}

async function request(app, pathname, { cookie = "", ...options } = {}) {
  const response = await fetch(`${app.baseUrl}${pathname}`, {
    ...options,
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}), ...options.headers },
    body: options.body && typeof options.body !== "string" ? JSON.stringify(options.body) : options.body
  });
  const contentType = response.headers.get("content-type") || "";
  const data = response.status === 204 || !contentType.includes("application/json") ? null : await response.json();
  const setCookie = response.headers.get("set-cookie") || "";
  return { response, data, cookie: setCookie.split(";", 1)[0] || "", setCookie };
}

test("admin authentication separates platform and workspace permissions", async (t) => {
  const app = await fixture();
  t.after(() => app.close());

  const anonymous = await request(app, "/api/admin/workspaces");
  assert.equal(anonymous.response.status, 401);
  assert.equal(anonymous.data.error, "请先登录管理后台");

  const target = await request(app, "/api/admin/auth/session?workspace=dingmai");
  assert.equal(target.response.status, 200);
  assert.equal(target.data.authenticated, false);
  assert.equal(target.data.targetWorkspace.id, "dingmai");

  const badLogin = await request(app, "/api/admin/auth/login", { method: "POST", body: { password: "wrong-password" } });
  assert.equal(badLogin.response.status, 401);

  const platformLogin = await request(app, "/api/admin/auth/login", { method: "POST", body: { password: "platform-password" } });
  assert.equal(platformLogin.response.status, 200);
  assert.equal(platformLogin.data.role, "platform");
  assert.match(platformLogin.cookie, /^dclaw_admin_session=/);

  const configured = await request(app, "/api/admin/workspaces/dingmai", {
    method: "PUT",
    cookie: platformLogin.cookie,
    body: { adminPassword: "dingmai-password" }
  });
  assert.equal(configured.response.status, 200);
  assert.equal(configured.data.passwordConfigured, true);
  assert.equal(JSON.stringify(configured.data).includes("dingmai-password"), false);

  const created = await request(app, "/api/admin/workspaces", {
    method: "POST",
    cookie: platformLogin.cookie,
    body: { id: "deepmega", slug: "deepmega", name: "DeepMega", adminPassword: "deepmega-password" }
  });
  assert.equal(created.response.status, 201);
  assert.equal(created.data.passwordConfigured, true);
  assert.equal(JSON.stringify(created.data).includes("admin_password_hash"), false);

  const platformWorkspaces = await request(app, "/api/admin/workspaces", { cookie: platformLogin.cookie });
  assert.deepEqual(new Set(platformWorkspaces.data.items.map((item) => item.id)), new Set(["dingmai", "deepmega"]));

  const workspaceLogin = await request(app, "/api/admin/auth/login", {
    method: "POST",
    body: { workspaceId: "dingmai", password: "dingmai-password" }
  });
  assert.equal(workspaceLogin.response.status, 200);
  assert.equal(workspaceLogin.data.role, "workspace");
  assert.equal(workspaceLogin.data.workspaceId, "dingmai");

  const ownWorkspaces = await request(app, "/api/admin/workspaces", { cookie: workspaceLogin.cookie });
  assert.deepEqual(ownWorkspaces.data.items.map((item) => item.id), ["dingmai"]);

  const ownChannels = await request(app, "/api/admin/workspaces/dingmai/channels", { cookie: workspaceLogin.cookie });
  assert.equal(ownChannels.response.status, 200);
  const otherWorkspace = await request(app, "/api/admin/workspaces/deepmega/channels", { cookie: workspaceLogin.cookie });
  assert.equal(otherWorkspace.response.status, 403);

  const agentCatalog = await request(app, "/api/admin/agents", { cookie: workspaceLogin.cookie });
  assert.equal(agentCatalog.response.status, 200);
  const mutateAgent = await request(app, "/api/admin/agents/platform-default", {
    method: "PUT",
    cookie: workspaceLogin.cookie,
    body: { name: "越权修改" }
  });
  assert.equal(mutateAgent.response.status, 403);

  const ownAccounts = await request(app, "/api/accounts", { cookie: workspaceLogin.cookie });
  assert.ok(ownAccounts.data.items.length > 0);
  assert.ok(ownAccounts.data.items.every((item) => item.workspaceId === "dingmai"));

  const changedPassword = await request(app, "/api/admin/workspaces/dingmai", {
    method: "PUT",
    cookie: platformLogin.cookie,
    body: { adminPassword: "new-dingmai-password" }
  });
  assert.equal(changedPassword.response.status, 200);
  const invalidatedSession = await request(app, "/api/admin/workspaces", { cookie: workspaceLogin.cookie });
  assert.equal(invalidatedSession.response.status, 401);

  const relogin = await request(app, "/api/admin/auth/login", {
    method: "POST",
    body: { workspaceId: "dingmai", password: "new-dingmai-password" }
  });
  const logout = await request(app, "/api/admin/auth/logout", { method: "POST", cookie: relogin.cookie });
  assert.equal(logout.response.status, 204);
  const afterLogout = await request(app, "/api/admin/workspaces", { cookie: relogin.cookie });
  assert.equal(afterLogout.response.status, 401);
});

test("expired admin sessions are rejected and removed", async (t) => {
  const app = await fixture();
  t.after(() => app.close());
  const login = await request(app, "/api/admin/auth/login", { method: "POST", body: { password: "platform-password" } });
  app.db.prepare("UPDATE admin_sessions SET expires_at = ?").run("2000-01-01T00:00:00.000Z");
  const session = await request(app, "/api/admin/auth/session", { cookie: login.cookie });
  assert.equal(session.data.authenticated, false);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM admin_sessions").get().count, 0);
});

test("admin sessions can remain valid without an hourly expiry", async (t) => {
  const app = await fixture({ adminSessionTtlHours: 0 });
  t.after(() => app.close());
  const login = await request(app, "/api/admin/auth/login", { method: "POST", body: { password: "platform-password" } });
  assert.equal(login.response.status, 200);
  assert.equal(login.data.expiresAt, null);
  assert.match(login.setCookie, /Max-Age=34560000/);
  assert.equal(app.db.prepare("SELECT expires_at AS expiresAt FROM admin_sessions").get().expiresAt, "9999-12-31T23:59:59.999Z");
  const session = await request(app, "/api/admin/auth/session", { cookie: login.cookie });
  assert.equal(session.data.authenticated, true);
  assert.equal(session.data.expiresAt, null);
});

test("preview launch URLs mirror the reusable handoff and long browser session", async (t) => {
  const app = await fixture();
  t.after(() => app.close());

  const login = await request(app, "/api/admin/auth/login", { method: "POST", body: { password: "platform-password" } });
  const issued = await request(app, "/api/admin/deployments/dingmai-website-assistant/preview-launch", {
    method: "POST",
    cookie: login.cookie
  });
  assert.equal(issued.response.status, 200);
  assert.equal(issued.response.headers.get("cache-control"), "no-store");
  const launchUrl = new URL(issued.data.launchUrl);
  assert.match(launchUrl.pathname, /^\/api\/preview-launch\/[A-Za-z0-9_-]{43}$/);
  assert.equal(launchUrl.search, "");

  const exchanged = await request(app, launchUrl.pathname, { redirect: "manual" });
  assert.equal(exchanged.response.status, 303);
  assert.match(exchanged.response.headers.get("location"), /^\/channels\/dingmai-assistant-web\?deployment=dingmai-website-assistant&preview=draft&t=\d+$/);
  assert.equal(exchanged.response.headers.get("referrer-policy"), "no-referrer");
  assert.match(exchanged.cookie, /^dclaw_preview_session_dingmai=/);
  assert.match(exchanged.setCookie, /Path=\/api\/admin/);
  assert.match(exchanged.setCookie, /HttpOnly/);
  assert.match(exchanged.setCookie, /Max-Age=2592000/);

  const reused = await request(app, launchUrl.pathname, { redirect: "manual" });
  assert.equal(reused.response.status, 303);
  assert.match(reused.cookie, /^dclaw_preview_session_dingmai=/);
  assert.notEqual(reused.cookie, exchanged.cookie);

  const sameDeployment = await request(app, "/api/admin/deployments/dingmai-website-assistant/preview", { cookie: exchanged.cookie });
  assert.equal(sameDeployment.response.status, 200);
  const sameWorkspaceDeployment = await request(app, "/api/admin/deployments/dingmai-miniapp-assistant/preview", { cookie: exchanged.cookie });
  assert.equal(sameWorkspaceDeployment.response.status, 200);

  app.store.createWorkspace({ id: "other-workspace", slug: "other-workspace", name: "其他工作区" });
  app.store.createWorkspaceChannel("other-workspace", { id: "other-website", provider: "website", name: "其他官网" });
  const otherWorkspace = await request(app, "/api/admin/channels/other-website/preview", { cookie: exchanged.cookie });
  assert.equal(otherWorkspace.response.status, 401);
  const generalAdminApi = await request(app, "/api/admin/workspaces", { cookie: exchanged.cookie });
  assert.equal(generalAdminApi.response.status, 401);

  app.db.prepare("UPDATE preview_launch_tickets SET expires_at = ?").run("2000-01-01T00:00:00.000Z");
  const expired = await request(app, launchUrl.pathname, { redirect: "manual" });
  assert.equal(expired.response.status, 410);
});

test("channel preview launch redirects establish the same workspace session", async (t) => {
  const app = await fixture();
  t.after(() => app.close());

  const login = await request(app, "/api/admin/auth/login", { method: "POST", body: { password: "platform-password" } });
  const issued = await request(app, "/api/admin/channels/dingmai-website/preview-launch", { method: "POST", cookie: login.cookie });
  const launchPath = new URL(issued.data.launchUrl).pathname;
  const exchanged = await request(app, launchPath, { redirect: "manual" });
  assert.equal(exchanged.response.status, 303);
  assert.match(exchanged.response.headers.get("location"), /^\/channels\/channel-preview\?channel=dingmai-website&preview=draft&t=\d+$/);
  const deploymentPreview = await request(app, "/api/admin/deployments/dingmai-website-assistant/preview", { cookie: exchanged.cookie });
  assert.equal(deploymentPreview.response.status, 200);
  const sameWorkspaceChannel = await request(app, "/api/admin/channels/dingmai-miniapp/preview", { cookie: exchanged.cookie });
  assert.equal(sameWorkspaceChannel.response.status, 200);
});

test("workspace console launch creates a reusable isolated 30-day session", async (t) => {
  const app = await fixture();
  t.after(() => app.close());

  const login = await request(app, "/api/admin/auth/login", { method: "POST", body: { password: "platform-password" } });
  const issued = await request(app, "/api/admin/workspaces/dingmai/console-launch", {
    method: "POST",
    cookie: login.cookie
  });
  assert.equal(issued.response.status, 200);
  assert.equal(issued.response.headers.get("cache-control"), "no-store");
  const launchUrl = new URL(issued.data.launchUrl);
  assert.equal(launchUrl.origin, app.baseUrl);
  assert.match(launchUrl.pathname, /^\/api\/workspace-console-launch\/[A-Za-z0-9_-]{43}$/);
  assert.equal(launchUrl.search, "");

  const exchanged = await request(app, launchUrl.pathname, {
    redirect: "manual",
    headers: { "x-forwarded-proto": "https" }
  });
  assert.equal(exchanged.response.status, 303);
  assert.equal(exchanged.response.headers.get("location"), "/console/?workspace=dingmai");
  assert.equal(exchanged.response.headers.get("cache-control"), "no-store");
  assert.equal(exchanged.response.headers.get("referrer-policy"), "no-referrer");
  assert.match(exchanged.cookie, /^dclaw_workspace_console_session_dingmai=/);
  assert.match(exchanged.setCookie, /Path=\/api/);
  assert.match(exchanged.setCookie, /HttpOnly/);
  assert.match(exchanged.setCookie, /SameSite=Lax/);
  assert.match(exchanged.setCookie, /Max-Age=2592000/);
  assert.match(exchanged.setCookie, /Secure/);

  const reused = await request(app, launchUrl.pathname, { redirect: "manual" });
  assert.equal(reused.response.status, 303);
  assert.match(reused.cookie, /^dclaw_workspace_console_session_dingmai=/);
  assert.notEqual(reused.cookie, exchanged.cookie);

  const session = await request(app, "/api/admin/auth/session?workspace=dingmai", { cookie: exchanged.cookie });
  assert.equal(session.data.authenticated, true);
  assert.equal(session.data.role, "workspace");
  assert.equal(session.data.workspaceId, "dingmai");

  const ownAccounts = await request(app, "/api/accounts?workspace=dingmai", {
    cookie: exchanged.cookie,
    headers: { "x-dclaw-workspace": "dingmai" }
  });
  assert.equal(ownAccounts.response.status, 200);
  assert.ok(ownAccounts.data.items.every((item) => item.workspaceId === "dingmai"));

  app.store.createWorkspace({ id: "other-workspace", slug: "other-workspace", name: "其他工作区" });
  const otherWorkspace = await request(app, "/api/admin/workspaces/other-workspace", {
    cookie: exchanged.cookie,
    headers: { "x-dclaw-workspace": "dingmai" }
  });
  assert.equal(otherWorkspace.response.status, 403);
  const workspaceList = await request(app, "/api/admin/workspaces", {
    cookie: exchanged.cookie,
    headers: { "x-dclaw-workspace": "dingmai" }
  });
  assert.deepEqual(workspaceList.data.items.map((item) => item.id), ["dingmai"]);
  const platformMutation = await request(app, "/api/admin/workspaces", {
    method: "POST",
    cookie: exchanged.cookie,
    headers: { "x-dclaw-workspace": "dingmai" },
    body: { id: "forbidden", slug: "forbidden", name: "无权限" }
  });
  assert.equal(platformMutation.response.status, 403);

  app.db.prepare("UPDATE workspace_console_launch_tickets SET expires_at = ?").run("2000-01-01T00:00:00.000Z");
  const expired = await request(app, launchUrl.pathname, { redirect: "manual" });
  assert.equal(expired.response.status, 410);
});

test("workspace console launch tickets survive a service restart", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "dclaw-console-launch-persistence-"));
  const databasePath = path.join(directory, "persistent.sqlite");
  let launchPath = "";
  const first = await fixture({ databasePath });
  try {
    const login = await request(first, "/api/admin/auth/login", { method: "POST", body: { password: "platform-password" } });
    const issued = await request(first, "/api/admin/workspaces/dingmai/console-launch", { method: "POST", cookie: login.cookie });
    launchPath = new URL(issued.data.launchUrl).pathname;
  } finally {
    await first.close();
  }

  const second = await fixture({ databasePath });
  try {
    const exchanged = await request(second, launchPath, { redirect: "manual" });
    assert.equal(exchanged.response.status, 303);
    const session = await request(second, "/api/admin/auth/session?workspace=dingmai", { cookie: exchanged.cookie });
    assert.equal(session.data.authenticated, true);
    assert.equal(session.data.workspaceId, "dingmai");
  } finally {
    await second.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("workspace console access is invalidated by disablement and password changes", async (t) => {
  const app = await fixture();
  t.after(() => app.close());
  const login = await request(app, "/api/admin/auth/login", { method: "POST", body: { password: "platform-password" } });

  const firstIssue = await request(app, "/api/admin/workspaces/dingmai/console-launch", { method: "POST", cookie: login.cookie });
  const firstPath = new URL(firstIssue.data.launchUrl).pathname;
  const firstExchange = await request(app, firstPath, { redirect: "manual" });
  await request(app, "/api/admin/workspaces/dingmai", { method: "PUT", cookie: login.cookie, body: { enabled: false } });
  const disabledSession = await request(app, "/api/admin/auth/session?workspace=dingmai", { cookie: firstExchange.cookie });
  assert.equal(disabledSession.data.authenticated, false);
  assert.equal((await request(app, firstPath, { redirect: "manual" })).response.status, 410);

  await request(app, "/api/admin/workspaces/dingmai", { method: "PUT", cookie: login.cookie, body: { enabled: true } });
  const secondIssue = await request(app, "/api/admin/workspaces/dingmai/console-launch", { method: "POST", cookie: login.cookie });
  const secondPath = new URL(secondIssue.data.launchUrl).pathname;
  const secondExchange = await request(app, secondPath, { redirect: "manual" });
  await request(app, "/api/admin/workspaces/dingmai", {
    method: "PUT",
    cookie: login.cookie,
    body: { adminPassword: "replacement-password" }
  });
  const changedSession = await request(app, "/api/admin/auth/session?workspace=dingmai", { cookie: secondExchange.cookie });
  assert.equal(changedSession.data.authenticated, false);
  assert.equal((await request(app, secondPath, { redirect: "manual" })).response.status, 410);
});

test("deleting a workspace cascades its console tickets and sessions", async (t) => {
  const app = await fixture();
  t.after(() => app.close());
  const login = await request(app, "/api/admin/auth/login", { method: "POST", body: { password: "platform-password" } });
  app.store.createWorkspace({ id: "temporary-workspace", slug: "temporary-workspace", name: "临时工作区" });
  const issued = await request(app, "/api/admin/workspaces/temporary-workspace/console-launch", { method: "POST", cookie: login.cookie });
  const launchPath = new URL(issued.data.launchUrl).pathname;
  const exchanged = await request(app, launchPath, { redirect: "manual" });

  app.db.prepare("DELETE FROM workspaces WHERE id = ?").run("temporary-workspace");
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM workspace_console_launch_tickets WHERE workspace_id = ?").get("temporary-workspace").count, 0);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM admin_sessions WHERE workspace_id = ?").get("temporary-workspace").count, 0);
  const session = await request(app, "/api/admin/auth/session?workspace=temporary-workspace", { cookie: exchanged.cookie });
  assert.equal(session.data.authenticated, false);
  assert.equal((await request(app, launchPath, { redirect: "manual" })).response.status, 410);
});

test("employee personal consoles activate once, isolate data, and reset securely", async (t) => {
  const app = await fixture();
  t.after(() => app.close());

  const admin = await request(app, "/api/admin/auth/login", { method: "POST", body: { password: "platform-password" } });
  const people = app.store.listPeople("dingmai");
  const person = people[0];
  assert.ok(person);

  const issued = await request(app, `/api/admin/people/${person.id}/access`, { cookie: admin.cookie });
  assert.equal(issued.response.status, 200);
  assert.equal(issued.data.access.activated, false);
  assert.equal("accessToken" in issued.data.access, false);
  const firstUrl = new URL(issued.data.access.accessUrl);
  assert.equal(firstUrl.pathname, "/employee/");
  assert.match(firstUrl.searchParams.get("token"), /^[A-Za-z0-9_-]{43}$/);
  const firstToken = firstUrl.searchParams.get("token");

  const publicAccess = await request(app, `/api/employee/auth/access/${firstToken}`);
  assert.equal(publicAccess.response.status, 200);
  assert.equal(publicAccess.data.access.personId, person.id);
  assert.equal(publicAccess.data.access.activated, false);
  assert.equal(JSON.stringify(publicAccess.data).includes("passwordHash"), false);
  assert.equal(JSON.stringify(publicAccess.data).includes("encryptedAccessToken"), false);

  const shortPassword = await request(app, "/api/employee/auth/activate", {
    method: "POST",
    body: { token: firstToken, password: "short" }
  });
  assert.equal(shortPassword.response.status, 400);

  const activated = await request(app, "/api/employee/auth/activate", {
    method: "POST",
    body: { token: firstToken, password: "employee-password" }
  });
  assert.equal(activated.response.status, 200);
  assert.equal(activated.data.role, "person");
  assert.match(activated.cookie, /^dclaw_person_session=/);
  assert.match(activated.setCookie, /HttpOnly/);
  assert.match(activated.setCookie, /Max-Age=2592000/);

  const duplicateActivation = await request(app, "/api/employee/auth/activate", {
    method: "POST",
    body: { token: firstToken, password: "another-password" }
  });
  assert.equal(duplicateActivation.response.status, 409);

  const personSession = await request(app, `/api/employee/auth/session?person=${person.id}`, { cookie: activated.cookie });
  assert.equal(personSession.data.authenticated, true);
  assert.equal(personSession.data.role, "person");
  assert.equal(personSession.data.personId, person.id);

  const secondPerson = app.store.createPerson("dingmai", { id: "second-employee", name: "第二位员工", title: "销售" });
  const websiteChannel = app.store.listWorkspaceChannels("dingmai").find((item) => item.provider === "website");
  const secondDeployment = app.store.createDeployment("dingmai", {
    id: "second-employee-website",
    accountId: "second-employee-account",
    workspaceChannelId: websiteChannel.id,
    personId: secondPerson.id,
    publicSlug: "second-employee-card"
  });
  const ownAccount = app.store.listAccounts({ personId: person.id })[0];
  assert.ok(ownAccount);
  const ownConversationId = Number(app.db.prepare(`INSERT INTO conversations
    (account_id, external_conversation_id, external_user_id, display_name)
    VALUES (?, ?, ?, ?)`
    ).run(ownAccount.id, "employee-own-conversation", "own-customer", "本人客户").lastInsertRowid);
  const otherConversationId = Number(app.db.prepare(`INSERT INTO conversations
    (account_id, external_conversation_id, external_user_id, display_name)
    VALUES (?, ?, ?, ?)`
    ).run(secondDeployment.accountId, "employee-other-conversation", "other-customer", "其他客户").lastInsertRowid);

  const personHeaders = { "x-dclaw-auth-scope": "person" };
  const ownAccounts = await request(app, "/api/accounts", { cookie: activated.cookie, headers: personHeaders });
  assert.equal(ownAccounts.response.status, 200);
  assert.ok(ownAccounts.data.items.length > 0);
  assert.ok(ownAccounts.data.items.every((item) => item.personId === person.id));
  assert.equal(ownAccounts.data.items.some((item) => item.id === secondDeployment.accountId), false);

  const ownConversation = await request(app, `/api/conversations/${ownConversationId}`, { cookie: activated.cookie, headers: personHeaders });
  assert.equal(ownConversation.response.status, 200);
  const otherAccount = await request(app, `/api/accounts/${secondDeployment.accountId}`, { cookie: activated.cookie, headers: personHeaders });
  assert.equal(otherAccount.response.status, 403);
  const otherConversation = await request(app, `/api/conversations/${otherConversationId}`, { cookie: activated.cookie, headers: personHeaders });
  assert.equal(otherConversation.response.status, 403);
  const adminApi = await request(app, "/api/admin/workspaces", { cookie: activated.cookie, headers: personHeaders });
  assert.equal(adminApi.response.status, 403);
  const adminWithBothCookies = await request(app, "/api/admin/workspaces", { cookie: `${admin.cookie}; ${activated.cookie}` });
  assert.equal(adminWithBothCookies.response.status, 200);

  const wrongPassword = await request(app, "/api/employee/auth/login", {
    method: "POST",
    body: { token: firstToken, password: "wrong-password" }
  });
  assert.equal(wrongPassword.response.status, 401);
  const relogin = await request(app, "/api/employee/auth/login", {
    method: "POST",
    body: { token: firstToken, password: "employee-password" }
  });
  assert.equal(relogin.response.status, 200);

  const reset = await request(app, `/api/admin/people/${person.id}/access/reset`, { method: "POST", cookie: admin.cookie });
  assert.equal(reset.response.status, 200);
  assert.equal(reset.data.access.activated, false);
  const nextUrl = new URL(reset.data.access.accessUrl);
  const nextToken = nextUrl.searchParams.get("token");
  assert.notEqual(nextToken, firstToken);
  assert.equal((await request(app, `/api/employee/auth/access/${firstToken}`)).response.status, 404);
  assert.equal((await request(app, "/api/accounts", { cookie: activated.cookie, headers: personHeaders })).response.status, 401);
  assert.equal((await request(app, `/api/employee/auth/access/${nextToken}`)).data.access.activated, false);
});
