/**
 * GitHub API 透明反代（EdgeOne Pages Function，catch-all 路由）
 *
 * 背景：编辑器所在网络直连 api.github.com 不稳定，且 EdgeOne 平台
 * 网关（eo_token Cookie 放行）下，带自定义头的请求无法完成 CORS 预检
 * （预检不携带 Cookie，网关 302 会打断预检）。
 *
 * 因此本函数的设计要点：
 * - 支持无预检的「简单请求」：GET / POST（Content-Type: text/plain）；
 * - POST + query _method=PUT 用于无预检写请求（浏览器 PUT 必预检）；
 * - query gh_token 注入为上游 Authorization 头（替代无法发送的自定义头）；
 * - 路径白名单：仅编辑器所需端点（/user、/zen、/rate_limit、本仓库
 *   contents），防止被当作通用代理滥用；
 * - 不做日志/缓存；凭据仅经用户自己的腾讯云边界转发到 GitHub。
 */

const UPSTREAM_HOST = "api.github.com";
const REPO_PATH_PREFIX = "/repos/LukeChou166/LukeChou166.github.io/";

/** 编辑器所需端点白名单 */
const ALLOWED_PATHS = [
  /^\/user\/?$/,
  /^\/zen\/?$/,
  /^\/rate_limit\/?$/,
  new RegExp(`^${REPO_PATH_PREFIX}`),
];

/** CORS 响应头：回显来源站点，并允许跨域 Cookie（网关放行依赖它） */
function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin || "*",
    "Access-Control-Allow-Headers":
      "Authorization, Accept, Content-Type, X-GitHub-Api-Version",
    "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, OPTIONS",
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Max-Age": "86400",
  };
}

export async function onRequest(context) {
  const { request } = context;
  const origin = request.headers.get("Origin") || "";

  // CORS 预检（直连场景 / 带自定义头的请求）
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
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

  // 路径白名单：仅放行编辑器所需端点
  if (!ALLOWED_PATHS.some(re => re.test(url.pathname))) {
    return new Response("Forbidden: path not allowed", {
      status: 403,
      headers: corsHeaders(origin),
    });
  }

  // 解析控制参数：_method（POST 转 PUT，规避浏览器 PUT 预检）、gh_token
  // （注入为上游 Authorization 头，规避带自定义头的预检）
  const query = new URLSearchParams(url.search);
  const overrideMethod = (query.get("_method") || "").toUpperCase();
  const ghToken = query.get("gh_token") || "";
  query.delete("_method");
  query.delete("gh_token");

  let method = request.method;
  if (request.method === "POST" && overrideMethod === "PUT") {
    method = "PUT";
  }
  // 编辑器写请求固定经 POST+_method=PUT 发送；同时保留直接 PUT 通道
  if (method === "PUT" && request.method !== "POST" && request.method !== "PUT") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: corsHeaders(origin),
    });
  }

  // 重建不含控制参数的转发 query
  const cleanQuery = query.toString();
  const upstreamURL = `https://${UPSTREAM_HOST}${url.pathname}${cleanQuery ? `?${cleanQuery}` : ""}`;

  // 上游请求头：Authorization 优先取 gh_token 注入；其余透传白名单头。
  // 用普通对象而非 Headers 实例——部分边缘运行时对 Headers 实例的
  // 受限头（User-Agent）写入会被静默忽略，普通对象可正常透传。
  const headers = {
    // GitHub API 强制要求 User-Agent，缺省会被 administrative rules 拒绝
    "User-Agent":
      request.headers.get("User-Agent") || "lukechou166-blog-editor-proxy",
  };
  if (ghToken) {
    headers["Authorization"] = `Bearer ${ghToken}`;
  } else if (request.headers.get("Authorization")) {
    headers["Authorization"] = request.headers.get("Authorization");
  }
  const accept = request.headers.get("Accept");
  if (accept) headers["Accept"] = accept;
  const apiVer = request.headers.get("X-GitHub-Api-Version");
  if (apiVer) headers["X-GitHub-Api-Version"] = apiVer;
  if (method === "PUT") {
    // 转发写请求体长度
    const len = request.headers.get("Content-Length");
    if (len) headers["Content-Length"] = len;
  }

  // 请求体：GET/HEAD 无体；写请求读成 buffer 转发最稳
  const body =
    method === "GET" || method === "HEAD"
      ? undefined
      : await request.arrayBuffer();

  let upstream;
  try {
    upstream = await fetch(upstreamURL, {
      method,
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
