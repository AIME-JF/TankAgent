import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import type { Application, Request, Response } from "express";
import type { SessionAccount } from "../shared/protocol.js";
import type { Store } from "./db.js";

const SESSION_MS = 14 * 24 * 60 * 60_000;
const OAUTH_MS = 10 * 60_000;
const CALLBACK = "/api/auth/feishu/callback";
const dummyHash = `${"0".repeat(32)}:${"0".repeat(128)}`;

function token() { return randomBytes(32).toString("base64url"); }
function digest(value: string) { return createHash("sha256").update(value).digest("hex"); }

function cookie(request: Request, name: string) {
  return request.headers.cookie?.split(";").map(part => part.trim()).find(part => part.startsWith(`${name}=`))?.slice(name.length + 1);
}

function username(raw: unknown) {
  if (typeof raw !== "string") return;
  const value = raw.normalize("NFKC").trim();
  if (!/^[\p{L}\p{N}_-]{2,24}$/u.test(value)) return;
  return { value, key: value.toLowerCase() };
}

function password(raw: unknown): raw is string {
  return typeof raw === "string" && raw.length >= 10 && raw.length <= 128 && Buffer.byteLength(raw) <= 256;
}

function passwordKey(value: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) => scrypt(value, salt, 64, (error, key) => error ? reject(error) : resolve(key)));
}

export function installAuth(app: Application, store: Store, origin: string, updateScores: () => void) {
  const secure = origin.startsWith("https:");
  const prefix = secure ? "__Host-" : "";
  const sessionName = `${prefix}arena_session`;
  const oauthName = `${prefix}arena_oauth`;
  const flags = { httpOnly: true, secure, sameSite: "lax" as const, path: "/" };
  const appId = process.env.FEISHU_APP_ID?.trim();
  const appSecret = process.env.FEISHU_APP_SECRET?.trim();
  const tenantKey = process.env.FEISHU_TENANT_KEY?.trim();
  const feishuEnabled = !!(secure && appId && appSecret && tenantKey);
  const attempts = new Map<string, { count: number; expires: number }>();
  let concurrentHashes = 0;

  function session(req: Request) {
    const value = cookie(req, sessionName);
    return value && /^[\w-]{43}$/.test(value) ? store.sessionUser(digest(value)) : undefined;
  }

  function signIn(req: Request, res: Response, account: SessionAccount) {
    const previous = cookie(req, sessionName);
    if (previous) store.removeSession(digest(previous));
    const value = token();
    store.addSession(digest(value), account.id, Date.now() + SESSION_MS);
    res.cookie(sessionName, value, { ...flags, maxAge: SESSION_MS });
  }

  function throttle(req: Request, res: Response, next: () => void) {
    const now = Date.now();
    for (const [key, entry] of attempts) if (entry.expires <= now) attempts.delete(key);
    const key = req.ip ?? "local";
    const count = attempts.get(key) ?? { count: 0, expires: now + 60_000 };
    if (count.count >= 20 || concurrentHashes >= 4 || (!attempts.has(key) && attempts.size >= 5_000)) {
      res.status(429).json({ error: "请求过多，请稍后再试。" });
      return;
    }
    count.count++;
    attempts.set(key, count);
    next();
  }

  app.get("/api/auth/session", (req, res) => {
    res.json({ account: session(req) ?? null, feishuEnabled });
  });

  app.post("/api/auth/register", throttle, async (req, res) => {
    const name = username(req.body?.username);
    const secret: unknown = req.body?.password;
    if (!name || !password(secret)) {
      res.status(400).json({ error: "用户名需为 2–24 个字母、汉字、数字、下划线或短横线，密码至少 10 个字符。" });
      return;
    }
    if (store.userByName(name.key)) { res.status(409).json({ error: "这个用户名已被使用。" }); return; }
    const salt = randomBytes(16).toString("hex");
    concurrentHashes++;
    try {
      const key = await passwordKey(secret, salt);
      if (store.userByName(name.key)) { res.status(409).json({ error: "这个用户名已被使用。" }); return; }
      const account = store.createUser(name.value, name.key, `${salt}:${key.toString("hex")}`, null);
      signIn(req, res, account);
      res.status(201).json({ account });
    } finally { concurrentHashes--; }
  });

  app.post("/api/auth/login", throttle, async (req, res) => {
    const name = username(req.body?.username);
    const secret: unknown = req.body?.password;
    if (!name || !password(secret)) { res.status(401).json({ error: "用户名或密码不正确。" }); return; }
    const user = store.userByName(name.key);
    const [salt, encoded] = (user?.passwordHash ?? dummyHash).split(":");
    concurrentHashes++;
    try {
      const key = await passwordKey(secret, salt);
      if (!timingSafeEqual(key, Buffer.from(encoded, "hex")) || !user?.passwordHash) {
        res.status(401).json({ error: "用户名或密码不正确。" });
        return;
      }
      const { id, username, color, role } = user;
      const account = { id, username, color, role };
      signIn(req, res, account);
      res.json({ account });
    } finally { concurrentHashes--; }
  });

  app.post("/api/auth/logout", (req, res) => {
    const value = cookie(req, sessionName);
    if (value) store.removeSession(digest(value));
    res.clearCookie(sessionName, flags).json({ ok: true });
  });

  app.get("/api/auth/feishu", throttle, (_req, res) => {
    if (!feishuEnabled) { res.redirect("/?login=unavailable"); return; }
    const state = token();
    const verifier = token();
    res.cookie(oauthName, `${state}.${verifier}`, { ...flags, maxAge: OAUTH_MS });
    const query = new URLSearchParams({ client_id: appId!, redirect_uri: origin + CALLBACK,
      response_type: "code", state, target_tenant: tenantKey!, code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url") });
    res.redirect(`https://accounts.feishu.cn/open-apis/authen/v1/authorize?${query}`);
  });

  app.get(CALLBACK, throttle, async (req, res) => {
    const [state, verifier] = cookie(req, oauthName)?.split(".") ?? [];
    res.clearCookie(oauthName, flags);
    if (!feishuEnabled || !state || !verifier || state !== req.query.state || typeof req.query.code !== "string") {
      res.redirect("/?login=failed");
      return;
    }
    try {
      const authResponse = await fetch("https://open.feishu.cn/open-apis/authen/v2/oauth/token", {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(8_000),
        body: JSON.stringify({ grant_type: "authorization_code", client_id: appId, client_secret: appSecret,
          code: req.query.code, redirect_uri: origin + CALLBACK, code_verifier: verifier }),
      });
      const auth = await authResponse.json() as { code?: number; access_token?: string };
      if (!authResponse.ok || (auth.code ?? 0) !== 0 || typeof auth.access_token !== "string") throw new Error("token");
      const response = await fetch("https://open.feishu.cn/open-apis/authen/v1/user_info", {
        headers: { Authorization: `Bearer ${auth.access_token}` }, signal: AbortSignal.timeout(8_000),
      });
      const profile = await response.json() as { code: number; data?: { tenant_key?: string; open_id?: string; name?: string } };
      if (!response.ok || profile.code !== 0 || !profile.data?.open_id) throw new Error("profile");
      if (profile.data.tenant_key !== tenantKey) { res.redirect("/?login=tenant"); return; }
      const name = typeof profile.data.name === "string" ? profile.data.name.trim() : "";
      if (!name) { res.redirect("/?login=profile"); return; }
      const account = store.signInFeishu(`${tenantKey}:${profile.data.open_id}`, name);
      signIn(req, res, account);
      updateScores();
      res.redirect("/");
    } catch { res.redirect("/?login=failed"); }
  });
  return session;
}
