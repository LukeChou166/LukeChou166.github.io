/**
 * GitHub API 透明反代（EdgeOne Pages Function，catch-all 路由）
 *
 * 用途：站点编辑器所在网络直连 api.github.com 不稳定（国内间歇性阻断），
 * 用自有 EdgeOne 边缘函数做透明转发。
 *
 * 安全说明：本函数不做日志/缓存，仅转发请求；仅放行 GET/HEAD/PUT
 * （编辑器所需），且目标 host 限定为 api.github.com。
 * 部署在用户自己的腾讯云 EdgeOne 项目下，凭据只经过自有边界。
 */

const ALLOWED_METHODS = new Set(["GET", "HEAD", "PUT"]);
const UPSTREAM_HOST = "api.github.com";

/** CORS 响应头：回显来源站点（编辑器使用无凭据 fetch，不涉及 cookie） */
function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin || "*",
    "Access-Control-Allow-Headers":
      "Authorization, Accept, Content-Type, X-GitHub-Api-Version",
    "Access-Control-Allow-Methods": "GET, HEAD, PUT, OPTIONS",
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Max-Age": "86400",
  };
}

export async function onRequest(context) {
  const { request } = context;
  const origin = request.headers.get("Origin") || "";

  // CORS 预检：浏览器因自定义请求头（Authorization 等）会先发 OPTIONS
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }

  // 仅放行编辑器所需方法
  if (!ALLOWED_METHODS.has(request.method)) {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: corsHeaders(origin),
    });
  }

  const url = new URL(request.url);

  // 根路径返回简单说明（便于人工确认部署成功）
  if (url.pathname === "/") {
    return new Response(
      "GitHub API proxy is running. Usage: <this-host>/<github-api-path>",
      {
        status: 200,
        headers: {
          ...corsHeaders(origin),
          "Content-Type": "text/plain; charset=utf-8",
        },
      }
    );
  }

  // 透明转发到 GitHub API（保留 path/query，如 ?ref=master）
  const upstreamURL = `https://${UPSTREAM_HOST}${url.pathname}${url.search}`;

  // 透传请求头（含 Authorization），去掉会导致问题的 Host/边缘节点头
  const headers = new Headers(request.headers);
  headers.delete("host");
  for (const key of [...headers.keys()]) {
    if (
      key.startsWith("cf-") ||
      key.startsWith("x-eo-") ||
      key.startsWith("x-forwarded") ||
      key === "x-real-ip"
    ) {
      headers.delete(key);
    }
  }

  // PUT 请求体较小（Base64 全文 JSON），读成 buffer 转发最稳
  const body =
    request.method === "GET" || request.method === "HEAD"
      ? undefined
      : await request.arrayBuffer();

  let upstream;
  try {
    upstream = await fetch(upstreamURL, {
      method: request.method,
      headers,
      body,
      redirect: "follow",
    });
  } catch (err) {
    return new Response(`Upstream fetch failed: ${err && err.message}`, {
      status: 502,
      headers: {
        ...corsHeaders(origin),
        "Content-Type": "text/plain; charset=utf-8",
      },
    });
  }

  // 透传响应，覆盖 CORS 头；禁缓存避免读到过期 sha 导致冲突误判
  const responseHeaders = new Headers(upstream.headers);
  for (const [key, value] of Object.entries(corsHeaders(origin))) {
    responseHeaders.set(key, value);
  }
  responseHeaders.set("Cache-Control", "no-store");

  return new Response(upstream.body, {
    status: upstream.status,
    headers: responseHeaders,
  });
}
