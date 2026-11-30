import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

const COOKIE_NAME = "dclaw_admin_session";
const LEGACY_PREVIEW_COOKIE_NAME = "dclaw_preview_session";
const PREVIEW_COOKIE_PREFIX = "dclaw_preview_session_";
const WORKSPACE_CONSOLE_COOKIE_PREFIX = "dclaw_workspace_console_session_";
const PERSON_SESSION_COOKIE_NAME = "dclaw_person_session";
const PASSWORD_MIN_LENGTH = 8;
const PERMANENT_SESSION_EXPIRY = "9999-12-31T23:59:59.999Z";
const PERSISTENT_COOKIE_MAX_AGE_MS = 400 * 24 * 60 * 60 * 1000;
const PREVIEW_LAUNCH_TICKET_TTL_MS = 2 * 60 * 1000;
const PREVIEW_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const WORKSPACE_CONSOLE_LAUNCH_TICKET_TTL_MS = 2 * 60 * 1000;
const WORKSPACE_CONSOLE_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PERSON_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export class AdminAuth {
  constructor({ store, credentialVault, platformPassword = "", required = false, sessionTtlHours = 0 } = {}) {
    this.store = store;
    this.credentialVault = credentialVault;
    this.platformPassword = String(platformPassword || "");
    this.required = Boolean(required);
    const ttlHours = Number(sessionTtlHours);
    this.sessionTtlMs = Number.isFinite(ttlHours) && ttlHours > 0 ? ttlHours * 60 * 60 * 1000 : 0;
    this.failures = new Map();
    if (this.required && !this.platformPassword) throw new Error("启用后台登录后必须配置平台管理员密码");
  }

  session(req, requestedWorkspaceId = "") {
    if (!this.required) return { authenticated: true, authRequired: false, role: "platform", workspaceId: null };
    const token = cookieValue(req, COOKIE_NAME);
    const row = token ? this.store.getAdminSession(tokenHash(token)) : null;
    if (row && (!requestedWorkspaceId || row.scopeType === "platform" || row.workspaceId === requestedWorkspaceId)) {
      return sessionView(row, true);
    }
    if (requestedWorkspaceId) {
      const workspace = this.store.getWorkspace(requestedWorkspaceId);
      const consoleToken = workspace ? cookieValue(req, workspaceConsoleCookieName(workspace)) : "";
      const consoleSession = consoleToken ? this.store.getAdminSession(tokenHash(consoleToken)) : null;
      if (consoleSession?.scopeType === "workspace" && consoleSession.workspaceId === requestedWorkspaceId) {
        return sessionView(consoleSession, true);
      }
    }
    return { authenticated: false, authRequired: true, role: null, workspaceId: requestedWorkspaceId || null };
  }

  login(req, res, { workspaceId = "", password = "" } = {}) {
    if (!this.required) return { authenticated: true, authRequired: false, role: "platform", workspaceId: null };
    this.assertLoginAllowed(req);
    const normalizedWorkspaceId = String(workspaceId || "").trim();
    const suppliedPassword = String(password || "");
    let scopeType = "platform";
    let workspace = null;
    let valid = false;
    if (normalizedWorkspaceId) {
      scopeType = "workspace";
      workspace = this.store.getWorkspace(normalizedWorkspaceId);
      const hash = this.store.getWorkspacePasswordHash(normalizedWorkspaceId);
      valid = Boolean(workspace && hash && verifyPassword(suppliedPassword, hash));
    } else {
      valid = secureTextEqual(suppliedPassword, this.platformPassword);
    }
    if (!valid) {
      this.recordFailure(req);
      const error = new Error(normalizedWorkspaceId && workspace && !workspace.passwordConfigured
        ? "该工作区尚未配置登录密码，请联系平台管理员"
        : "登录密码不正确");
      error.status = 401;
      throw error;
    }
    this.clearFailures(req);
    const existingToken = cookieValue(req, COOKIE_NAME);
    if (existingToken) this.store.deleteAdminSession(tokenHash(existingToken));
    const token = randomBytes(32).toString("base64url");
    const expiresAt = this.sessionTtlMs ? new Date(Date.now() + this.sessionTtlMs).toISOString() : PERMANENT_SESSION_EXPIRY;
    this.store.createAdminSession({ tokenHash: tokenHash(token), scopeType, workspaceId: workspace?.id || null, expiresAt });
    setSessionCookie(req, res, token, this.sessionTtlMs || PERSISTENT_COOKIE_MAX_AGE_MS);
    return {
      authenticated: true,
      authRequired: true,
      role: scopeType,
      workspaceId: workspace?.id || null,
      workspace: workspace ? workspaceSummary(workspace) : null,
      expiresAt: this.sessionTtlMs ? expiresAt : null
    };
  }

  logout(req, res) {
    const token = cookieValue(req, COOKIE_NAME);
    if (token) this.store.deleteAdminSession(tokenHash(token));
    const previewCookies = cookieEntries(req).filter(([name]) => name === LEGACY_PREVIEW_COOKIE_NAME || name.startsWith(PREVIEW_COOKIE_PREFIX));
    for (const [, previewToken] of previewCookies) if (previewToken) this.store.deletePreviewSession(tokenHash(previewToken));
    const consoleCookies = cookieEntries(req).filter(([name]) => name.startsWith(WORKSPACE_CONSOLE_COOKIE_PREFIX));
    for (const [, consoleToken] of consoleCookies) if (consoleToken) this.store.deleteAdminSession(tokenHash(consoleToken));
    clearSessionCookie(req, res);
    for (const [name] of previewCookies) clearPreviewCookie(req, res, name);
    if (!previewCookies.some(([name]) => name === LEGACY_PREVIEW_COOKIE_NAME)) clearPreviewCookie(req, res, LEGACY_PREVIEW_COOKIE_NAME);
    for (const [name] of consoleCookies) clearWorkspaceConsoleCookie(req, res, name);
  }

  ensurePersonAccess(personId) {
    const person = this.store.getPerson(String(personId || ""));
    if (!person) throw notFound("智能员工不存在");
    let access = this.store.getPersonAccess(person.id);
    if (!access) access = this.rotatePersonAccess(person.id);
    return this.personAccessView(access);
  }

  resetPersonAccess(personId) {
    const person = this.store.getPerson(String(personId || ""));
    if (!person) throw notFound("智能员工不存在");
    return this.personAccessView(this.rotatePersonAccess(person.id));
  }

  personAccess(token) {
    const access = this.store.getPersonAccessByTokenHash(tokenHash(token));
    if (!access || !access.enabled) throw notFound("员工中台链接无效或已停用");
    return this.personAccessView(access, false);
  }

  activatePerson(req, res, { token = "", password = "" } = {}) {
    const access = this.store.getPersonAccessByTokenHash(tokenHash(token));
    if (!access || !access.enabled) throw notFound("员工中台链接无效或已停用");
    if (access.passwordHash) throw conflict("该员工账号已经激活，请直接登录");
    const normalizedPassword = this.validatePersonPassword(password);
    this.store.setPersonPassword(access.personId, hashPassword(normalizedPassword));
    this.store.deletePersonSessions(access.personId);
    return this.createPersonLoginSession(req, res, access);
  }

  loginPerson(req, res, { token = "", password = "" } = {}) {
    this.assertLoginAllowed(req);
    const access = this.store.getPersonAccessByTokenHash(tokenHash(token));
    const valid = Boolean(access?.enabled && access.passwordHash && verifyPassword(String(password || ""), access.passwordHash));
    if (!valid) {
      this.recordFailure(req);
      throw unauthorized(access && !access.passwordHash ? "该员工账号尚未激活，请先设置密码" : "登录密码不正确");
    }
    this.clearFailures(req);
    return this.createPersonLoginSession(req, res, access);
  }

  personSession(req) {
    const token = cookieValue(req, PERSON_SESSION_COOKIE_NAME);
    const row = token ? this.store.getPersonSession(tokenHash(token)) : null;
    return row ? {
      authenticated: true,
      authRequired: true,
      role: "person",
      workspaceId: row.workspaceId,
      personId: row.personId,
      workspace: { id: row.workspaceId, name: row.workspaceName, slug: row.workspaceSlug },
      person: { id: row.personId, name: row.personName, title: row.personTitle, avatarUrl: row.avatarUrl },
      expiresAt: row.expiresAt
    } : { authenticated: false, authRequired: true, role: null, workspaceId: null, personId: null };
  }

  logoutPerson(req, res) {
    const token = cookieValue(req, PERSON_SESSION_COOKIE_NAME);
    if (token) this.store.deletePersonSession(tokenHash(token));
    clearPersonSessionCookie(req, res);
  }

  requireSession(req, res, next) {
    const personSession = this.personSession(req);
    const personScopeRequested = String(req.header("x-dclaw-auth-scope") || "").toLowerCase() === "person";
    if (personScopeRequested) {
      if (!personSession.authenticated) return res.status(401).json({ error: "请先登录个人中台", code: "PERSON_LOGIN_REQUIRED" });
      req.adminSession = personSession;
      return next();
    }
    const requestedWorkspaceId = String(req.header("x-dclaw-workspace") || req.query.workspace || "").trim();
    const session = this.session(req, requestedWorkspaceId);
    if (session.authenticated) req.adminSession = session;
    else if (personSession.authenticated) req.adminSession = personSession;
    else return res.status(401).json({ error: "请先登录管理后台", code: "ADMIN_LOGIN_REQUIRED" });
    next();
  }

  issuePreviewLaunch(session, { deploymentId = "", channelId = "" } = {}) {
    const scope = deploymentId ? { type: "deployment", id: String(deploymentId) } : channelId ? { type: "channel", id: String(channelId) } : null;
    if (!session?.authenticated || !scope) throw unauthorized("预览权限无效");
    const resource = scope.type === "deployment" ? this.store.getDeployment(scope.id) : this.store.getWorkspaceChannel(scope.id);
    if (!resource) throw notFound("预览对象不存在");
    if (session.role === "workspace" && resource.workspaceId !== session.workspaceId) throw forbidden("无权预览其他工作区");
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + PREVIEW_LAUNCH_TICKET_TTL_MS).toISOString();
    const launchPath = scope.type === "deployment"
      ? `/channels/${encodeURIComponent(resource.publicSlug)}?deployment=${encodeURIComponent(resource.id)}&preview=draft&t=${Date.now()}`
      : `/channels/channel-preview?channel=${encodeURIComponent(resource.id)}&preview=draft&t=${Date.now()}`;
    this.store.createPreviewLaunchTicket({
      tokenHash: tokenHash(token),
      workspaceId: resource.workspaceId,
      resourceType: scope.type,
      resourceId: scope.id,
      launchPath,
      expiresAt
    });
    return { token, expiresAt };
  }

  issueWorkspaceConsoleLaunch(session, workspaceId) {
    if (!session?.authenticated) throw unauthorized("工作区访问权限无效");
    const workspace = this.store.getWorkspace(String(workspaceId || ""));
    if (!workspace || !workspace.enabled) throw notFound("工作区不存在或已停用");
    if (session.role === "workspace" && workspace.id !== session.workspaceId) throw forbidden("无权打开其他工作区");
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + WORKSPACE_CONSOLE_LAUNCH_TICKET_TTL_MS).toISOString();
    this.store.createWorkspaceConsoleLaunchTicket({ tokenHash: tokenHash(token), workspaceId: workspace.id, expiresAt });
    return { token, expiresAt };
  }

  redeemWorkspaceConsoleLaunch(req, res, token) {
    const ticket = this.store.redeemWorkspaceConsoleLaunchTicket(tokenHash(token));
    if (!ticket) throw gone("工作区启动链接已过期，请从管理后台重新打开");
    const sessionToken = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + WORKSPACE_CONSOLE_SESSION_TTL_MS).toISOString();
    this.store.createAdminSession({ tokenHash: tokenHash(sessionToken), scopeType: "workspace", workspaceId: ticket.workspaceId, expiresAt });
    setWorkspaceConsoleCookie(req, res, workspaceConsoleCookieName({ id: ticket.workspaceId, slug: ticket.workspaceSlug }), sessionToken, WORKSPACE_CONSOLE_SESSION_TTL_MS);
    return { ...ticket, launchPath: `/console/?workspace=${encodeURIComponent(ticket.workspaceId)}`, expiresAt };
  }

  redeemPreviewLaunch(req, res, token) {
    const ticket = this.store.redeemPreviewLaunchTicket(tokenHash(token));
    if (!ticket) throw gone("预览启动链接已过期，请从管理后台重新打开");
    const previewToken = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + PREVIEW_SESSION_TTL_MS).toISOString();
    this.store.createPreviewSession({ tokenHash: tokenHash(previewToken), workspaceId: ticket.workspaceId, expiresAt });
    setPreviewCookie(req, res, previewCookieName(this.store.getWorkspace(ticket.workspaceId)), previewToken, PREVIEW_SESSION_TTL_MS);
    return { ...ticket, expiresAt };
  }

  authorizePreview(req) {
    const workspaceId = this.previewWorkspaceId(req.path);
    if (!workspaceId) return false;
    const cookieToken = cookieValue(req, previewCookieName(this.store.getWorkspace(workspaceId)));
    const session = cookieToken ? this.store.getPreviewSession(tokenHash(cookieToken)) : null;
    return Boolean(session && workspaceId === session.workspaceId);
  }

  setWorkspacePassword(workspaceId, password) {
    const normalized = this.validateWorkspacePassword(password);
    this.store.setWorkspacePasswordHash(workspaceId, hashPassword(normalized));
    this.store.deleteWorkspaceAdminSessions(workspaceId);
    this.store.deleteWorkspacePreviewAccess(workspaceId);
    this.store.deleteWorkspaceConsoleLaunchTickets(workspaceId);
  }

  validateWorkspacePassword(password) {
    const normalized = String(password || "");
    if (normalized.length < PASSWORD_MIN_LENGTH) throw new TypeError(`工作区密码至少需要 ${PASSWORD_MIN_LENGTH} 位`);
    return normalized;
  }

  validatePersonPassword(password) {
    const normalized = String(password || "");
    if (normalized.length < PASSWORD_MIN_LENGTH) throw new TypeError(`个人密码至少需要 ${PASSWORD_MIN_LENGTH} 位`);
    return normalized;
  }

  rotatePersonAccess(personId) {
    const accessToken = randomBytes(32).toString("base64url");
    this.store.deletePersonSessions(personId);
    return this.store.savePersonAccess({
      personId,
      accessTokenHash: tokenHash(accessToken),
      encryptedAccessToken: this.credentialVault.encrypt(accessToken),
      passwordHash: "",
      activatedAt: null
    });
  }

  personAccessView(access, includeToken = true) {
    return {
      personId: access.personId,
      workspaceId: access.workspaceId,
      workspaceName: access.workspaceName,
      personName: access.personName,
      personTitle: access.personTitle,
      avatarUrl: access.avatarUrl,
      activated: Boolean(access.passwordHash),
      activatedAt: access.activatedAt,
      accessToken: includeToken ? this.credentialVault.decrypt(access.encryptedAccessToken) : undefined
    };
  }

  createPersonLoginSession(req, res, access) {
    const sessionToken = randomBytes(32).toString("base64url");
    const expiresAt = new Date(Date.now() + PERSON_SESSION_TTL_MS).toISOString();
    this.store.createPersonSession({ tokenHash: tokenHash(sessionToken), personId: access.personId, expiresAt });
    setPersonSessionCookie(req, res, sessionToken, PERSON_SESSION_TTL_MS);
    return { authenticated: true, role: "person", workspaceId: access.workspaceId, personId: access.personId, expiresAt };
  }

  assertLoginAllowed(req) {
    const entry = this.failures.get(clientKey(req));
    if (!entry || entry.resetAt <= Date.now()) return;
    if (entry.count < 8) return;
    const error = new Error("登录尝试过于频繁，请稍后再试");
    error.status = 429;
    throw error;
  }

  recordFailure(req) {
    const key = clientKey(req);
    const existing = this.failures.get(key);
    const entry = !existing || existing.resetAt <= Date.now() ? { count: 0, resetAt: Date.now() + 15 * 60 * 1000 } : existing;
    entry.count += 1;
    this.failures.set(key, entry);
  }

  clearFailures(req) {
    this.failures.delete(clientKey(req));
  }

  previewWorkspaceId(pathname) {
    let match = String(pathname || "").match(/^\/api\/admin\/deployments\/([^/]+)\/preview(?:\/|$)/);
    if (match) {
      const deploymentId = decodePathSegment(match[1]);
      return deploymentId ? this.store.getDeployment(deploymentId)?.workspaceId || "" : "";
    }
    match = String(pathname || "").match(/^\/api\/admin\/channels\/([^/]+)\/preview$/);
    const channelId = match ? decodePathSegment(match[1]) : "";
    return channelId ? this.store.getWorkspaceChannel(channelId)?.workspaceId || "" : "";
  }
}

export function workspaceSummary(workspace) {
  return workspace ? { id: workspace.id, name: workspace.name, slug: workspace.slug, passwordConfigured: workspace.passwordConfigured } : null;
}

function hashPassword(password) {
  const salt = randomBytes(16);
  const derived = scryptSync(password, salt, 64);
  return `scrypt$${salt.toString("base64url")}$${derived.toString("base64url")}`;
}

function verifyPassword(password, stored) {
  const [scheme, encodedSalt, encodedHash] = String(stored || "").split("$");
  if (scheme !== "scrypt" || !encodedSalt || !encodedHash) return false;
  try {
    const expected = Buffer.from(encodedHash, "base64url");
    const actual = scryptSync(String(password || ""), Buffer.from(encodedSalt, "base64url"), expected.length);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

function secureTextEqual(left, right) {
  const leftHash = createHash("sha256").update(String(left || "")).digest();
  const rightHash = createHash("sha256").update(String(right || "")).digest();
  return timingSafeEqual(leftHash, rightHash) && Boolean(right);
}

function tokenHash(token) {
  return createHash("sha256").update(String(token || "")).digest("hex");
}

function cookieValue(req, name) {
  return cookieEntries(req).find(([entryName]) => entryName === name)?.[1] || "";
}

function cookieEntries(req) {
  const entries = [];
  for (const part of String(req.headers.cookie || "").split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    try { entries.push([part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1).trim())]); } catch {}
  }
  return entries;
}

function previewCookieName(workspace) {
  const scope = String(workspace?.slug || workspace?.id || "preview").replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 80);
  return `${PREVIEW_COOKIE_PREFIX}${scope}`;
}

function workspaceConsoleCookieName(workspace) {
  const scope = String(workspace?.slug || workspace?.id || "workspace").replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 80);
  return `${WORKSPACE_CONSOLE_COOKIE_PREFIX}${scope}`;
}

function setSessionCookie(req, res, token, maxAgeMs) {
  const secure = req.secure || String(req.headers["x-forwarded-proto"] || "").split(",", 1)[0].trim() === "https";
  res.setHeader("Set-Cookie", `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAgeMs / 1000)}${secure ? "; Secure" : ""}`);
}

function clearSessionCookie(req, res) {
  const secure = req.secure || String(req.headers["x-forwarded-proto"] || "").split(",", 1)[0].trim() === "https";
  res.setHeader("Set-Cookie", `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`);
}

function setPreviewCookie(req, res, name, token, maxAgeMs) {
  const secure = req.secure || String(req.headers["x-forwarded-proto"] || "").split(",", 1)[0].trim() === "https";
  res.append("Set-Cookie", `${name}=${encodeURIComponent(token)}; Path=/api/admin; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAgeMs / 1000)}${secure ? "; Secure" : ""}`);
}

function clearPreviewCookie(req, res, name) {
  const secure = req.secure || String(req.headers["x-forwarded-proto"] || "").split(",", 1)[0].trim() === "https";
  res.append("Set-Cookie", `${name}=; Path=/api/admin; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`);
}

function setWorkspaceConsoleCookie(req, res, name, token, maxAgeMs) {
  const secure = req.secure || String(req.headers["x-forwarded-proto"] || "").split(",", 1)[0].trim() === "https";
  res.append("Set-Cookie", `${name}=${encodeURIComponent(token)}; Path=/api; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAgeMs / 1000)}${secure ? "; Secure" : ""}`);
}

function clearWorkspaceConsoleCookie(req, res, name) {
  const secure = req.secure || String(req.headers["x-forwarded-proto"] || "").split(",", 1)[0].trim() === "https";
  res.append("Set-Cookie", `${name}=; Path=/api; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`);
}

function setPersonSessionCookie(req, res, token, maxAgeMs) {
  const secure = req.secure || String(req.headers["x-forwarded-proto"] || "").split(",", 1)[0].trim() === "https";
  res.setHeader("Set-Cookie", `${PERSON_SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/api; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAgeMs / 1000)}${secure ? "; Secure" : ""}`);
}

function clearPersonSessionCookie(req, res) {
  const secure = req.secure || String(req.headers["x-forwarded-proto"] || "").split(",", 1)[0].trim() === "https";
  res.setHeader("Set-Cookie", `${PERSON_SESSION_COOKIE_NAME}=; Path=/api; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`);
}

function sessionView(row, authRequired) {
  return {
    authenticated: true,
    authRequired,
    role: row.scopeType,
    workspaceId: row.workspaceId || null,
    workspace: row.workspaceId ? { id: row.workspaceId, name: row.workspaceName, slug: row.workspaceSlug } : null,
    expiresAt: row.expiresAt === PERMANENT_SESSION_EXPIRY ? null : row.expiresAt
  };
}

function clientKey(req) {
  return `${req.ip || req.socket?.remoteAddress || "unknown"}:${String(req.body?.workspaceId || "platform")}`;
}

function decodePathSegment(value) {
  try { return decodeURIComponent(value); } catch { return ""; }
}

function unauthorized(message) {
  const error = new Error(message);
  error.status = 401;
  return error;
}

function forbidden(message) {
  const error = new Error(message);
  error.status = 403;
  return error;
}

function notFound(message) {
  const error = new Error(message);
  error.status = 404;
  return error;
}

function gone(message) {
  const error = new Error(message);
  error.status = 410;
  return error;
}

function conflict(message) {
  const error = new Error(message);
  error.status = 409;
  return error;
}
