import serverless from "serverless-http";
const labHeaders = ["x-lab-proxy-secret", "x-lab-client-ip", "x-lab-country"];
// A redirect can present either the public path or the function's own path.
function publicPath(path) {
  const prefix = "/.netlify/functions/api";
  if (!path.startsWith(prefix)) return path;
  const suffix = path.slice(prefix.length);
  return suffix === "/health" ? "/health" : "/api" + suffix;
}
// These statuses and HEAD requests must not be given a body.
function reply(method, status, headers, body) {
  const empty = method === "HEAD" || [204, 205, 304].includes(status);
  return new Response(empty ? null : body, { status, headers });
}
export function createFunction(app) {
  const wrapped = serverless(app);
  return async (request, context) => {
    const url = new URL(request.url);
    const headers = Object.fromEntries(request.headers);
    // Only the proxy may send these, so a browser's copies never reach the app.
    for (const name of labHeaders) delete headers[name];
    const query = new Map();
    for (const [key, value] of url.searchParams) query.set(key, [...(query.get(key) ?? []), value]);
    const result = await wrapped({
      path: publicPath(url.pathname),
      httpMethod: request.method,
      headers,
      multiValueQueryStringParameters: Object.fromEntries(query),
      body: Buffer.from(await request.arrayBuffer()).toString("base64"),
      isBase64Encoded: true,
      requestContext: { identity: { sourceIp: context.ip } },
    }, {});
    const out = new Headers(result.headers);
    for (const [key, values] of Object.entries(result.multiValueHeaders ?? {}))
      for (const value of values) out.append(key, value);
    // serverless-http has already joined any chunks.
    out.delete("transfer-encoding");
    return reply(request.method, result.statusCode, out,
      Buffer.from(result.body, result.isBase64Encoded ? "base64" : "utf8"));
  };
}
// Keep browser cookies same-origin while the API uses allowlisted Render egress.
export function createProxy(origin, { secret, request: send = fetch } = {}) {
  const target = new URL(origin);
  if (target.protocol !== "https:" || !target.hostname.endsWith(".onrender.com") ||
      target.username || target.password || target.pathname !== "/" || target.search || target.hash)
    throw new Error("API_ORIGIN must be an HTTPS Render service origin");
  return async (request, context) => {
    const url = new URL(request.url);
    const path = publicPath(url.pathname);
    const { method } = request;
    if (!(path === "/health" || path.startsWith("/api/")) ||
        !["GET", "HEAD", "POST", "DELETE", "OPTIONS"].includes(method))
      return reply(method, 404, { "Content-Type": "application/json" },
        JSON.stringify({ error: "Route not found." }));
    const headers = {};
    for (const [key, value] of request.headers)
      if (["origin", "cookie", "content-type", "x-csrf-token", "x-audio-consent", "x-interview-version"].includes(key))
        headers[key] = value;
    // Visitor details come only from Netlify's context, never from the request.
    if (secret) {
      headers["x-lab-proxy-secret"] = secret;
      if (context.ip) headers["x-lab-client-ip"] = context.ip;
      if (context.geo?.country?.code) headers["x-lab-country"] = context.geo.country.code;
    }
    const query = url.searchParams.toString();
    try {
      const response = await send(target.origin + path + (query ? "?" + query : ""), {
        method, headers, redirect:"error", signal:AbortSignal.timeout(55000),
        ...(["GET", "HEAD"].includes(method) ? {} : {
          body:Buffer.from(await request.arrayBuffer()),
        }),
      });
      const out = new Headers({"Cache-Control":"no-store"});
      for (const key of ["content-type", "content-disposition", "x-request-id", "retry-after"])
        if (response.headers.has(key)) out.set(key, response.headers.get(key));
      for (const cookie of response.headers.getSetCookie()) out.append("Set-Cookie", cookie);
      return reply(method, response.status, out, Buffer.from(await response.arrayBuffer()));
    } catch {
      return reply(method, 503, {"Content-Type":"application/json","Cache-Control":"no-store","Retry-After":"5"},
        JSON.stringify({error:"The interview server is starting or unavailable. Please retry in a moment."}));
    }
  };
}
let cached;
export default async function handle(request, context) {
  try {
    const { API_ORIGIN, PROXY_SECRET } = process.env;
    if (API_ORIGIN)
      return await createProxy(API_ORIGIN, { secret: PROXY_SECRET })(request, context);
    cached ??= import("../../dist/runtime.js")
      .then(({ initializeRuntime }) => initializeRuntime(true))
      .then(({ app }) => createFunction(app));
    const fn = await cached;
    return await fn(request, context);
  } catch (error) {
    cached = undefined;
    // Classify startup failures without logging messages, URIs or credentials.
    const category = error?.name === "MongoServerSelectionError"
      ? "database_connection"
      : error?.name === "MongoServerError"
        ? "database_operation"
        : "runtime_configuration";
    console.error(JSON.stringify({ event: "function_initialization_failed", category,
      ...(Number.isInteger(error?.code) ? { code: error.code } : {}) }));
    return reply(request.method, 503, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    }, JSON.stringify({
      error: "Service unavailable. Check server configuration and try again.",
    }));
  }
}
