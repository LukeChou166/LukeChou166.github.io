/**
 * 编辑模块：所有者会话（specs/003-online-book-editor）
 * 决策来源：research.md R1（PAT 直连校验）/ R6（站点配置）；
 * 存储契约：contracts/local-storage.md（键 reader:owner-session）
 */
import type { OwnerSession } from "../types";

/**
 * 站点与仓库配置（research.md R6）。
 * 注意：owner 与 site-src/astro-paper.config.ts 的 site.profile 对应账号联动，
 * 变更时 MUST 同步两处。
 */
export const EDITOR_CONFIG = {
  owner: "LukeChou166",
  /**
   * 实际仓库名，与 git remote 一致（2026-11-07 修正：`luluyouyue.github.io`
   * 为改名前旧名，API 对旧名返回 301；GET 可跟随重定向，但 PUT 遇 301
   * 会被浏览器降级为 GET 导致保存失败，MUST 直连现名）。
   */
  repo: "LukeChou166.github.io",
  branch: "master",
} as const;

const SESSION_KEY = "reader:owner-session";
const API_BASE_KEY = "reader:gh-api-base";
const DEFAULT_API_BASE = "https://api.github.com";

/**
 * 可选自定义 API 地址（contracts/local-storage.md：reader:gh-api-base）。
 * api.github.com 在部分网络环境（如中国大陆）直连不稳定，所有者可在登录
 * 对话框填入自建反代地址（如 Cloudflare Worker）；留空 = 官方地址。
 */
export function getAPIBase(): string {
  try {
    const v = (localStorage.getItem(API_BASE_KEY) ?? "")
      .trim()
      .replace(/\/+$/, "");
    return v || DEFAULT_API_BASE;
  } catch {
    return DEFAULT_API_BASE;
  }
}

export function saveAPIBase(base: string): void {
  try {
    const v = base.trim().replace(/\/+$/, "");
    if (v) localStorage.setItem(API_BASE_KEY, v);
    else localStorage.removeItem(API_BASE_KEY);
  } catch {
    /* 忽略 */
  }
}

export function apiUrl(path: string): string {
  return `${getAPIBase()}${path}`;
}

/* ---------------- 多端点回退链（2026-11-28：应对 api.github.com 直连阻断） ---------------- */

/**
 * 自有 EdgeOne 反代（部署在用户自己腾讯云账号下的 Makers 项目，
 * 函数源码：deploy-edgeone/functions/[[path]].js）。
 * EdgeOne 平台级网关要求首次访问携带 eo_token/eo_time 换取浏览器
 * Cookie，之后同域请求（含 CORS 预检 OPTIONS）凭 Cookie 放行。
 * 因此：
 * - 所有发往该端点的 fetch 必须带 credentials: "include"（跨域携带 Cookie）；
 * - initEditor 启动时调用 warmEdgeProxy() 预热换取 Cookie；
 * - 本函数不对请求做日志/缓存，凭据只经过用户自己的腾讯云边界。
 */
const EDGE_PROXY = {
  base: "https://gh-api-proxy-a4kuaxhv.edgeone.cool",
  authQuery: "eo_token=7d15dd096b50f8482bb68c6ad889a0fc&eo_time=1795840530",
};

/**
 * 拼接 EdgeOne 反代 URL：
 * - 恒定追加网关参数（eo_token/eo_time，换 Cookie 与直通放行）；
 * - gh_token：经 query 注入为上游 Authorization 头——因为 EdgeOne 网关
 *   下带自定义头的请求无法完成 CORS 预检（预检不携带 Cookie），只能走
 *   「无自定义头的简单请求」；
 * - asPut：浏览器 PUT 必触发预检，故写请求经 POST + _method=PUT 转换。
 */
function edgeProxyUrl(path: string, token: string, asPut: boolean): string {
  const params = new URLSearchParams(EDGE_PROXY.authQuery);
  if (token) params.set("gh_token", token);
  if (asPut) params.set("_method", "PUT");
  const sep = path.includes("?") ? "&" : "?";
  return `${EDGE_PROXY.base}${path}${sep}${params.toString()}`;
}

/**
 * 预热 EdgeOne 网关：携带 eo_token 访问一次，使浏览器拿到放行 Cookie。
 * 用 no-cors 模式：网关 302 重定向链的中间响应不一定带 CORS 头，
 * cors 模式会在重定向时失败；no-cors 只求 Cookie 落地，不读响应。
 * 每次页面加载调用一次；失败静默（回退链会自动走其他端点）。
 */
export async function warmEdgeProxy(): Promise<boolean> {
  try {
    await fetch(edgeProxyUrl("/", "", false), {
      mode: "no-cors",
      credentials: "include",
      signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * 公共只读 CORS 代理回退（仅用于公开仓库的无凭据 GET）。
 * 请求经这些代理时绝不携带 Authorization 头，token 不经过第三方。
 * 候选次序（2026-11-28 实测）：
 * - cors.lol 最快最稳（0.8s）；allorigins 可用但偏慢（7s+）；
 * - codetabs 偶发 522/超时；corsproxy.io 已要求 API key（401）故弃用。
 */
const PUBLIC_READ_PROXIES: ((url: string) => string)[] = [
  url => `https://api.cors.lol/?url=${encodeURIComponent(url)}`,
  url => `https://api.allorigins.win/raw?url=${encodeURIComponent(url)}`,
  url => `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(url)}`,
];

export type EndpointKind = "custom" | "edge-proxy" | "official" | "public-proxy";

const ENDPOINT_LABELS: Record<EndpointKind, string> = {
  custom: "自定义反代",
  "edge-proxy": "自有 EdgeOne 反代",
  official: "官方 api.github.com",
  "public-proxy": "公共只读代理",
};

interface EndpointPlan {
  url: string;
  kind: EndpointKind;
  /** 是否携带凭据头；公共只读代理永远 false */
  withAuth: boolean;
}

/**
 * 生成候选端点链（按优先级）：
 * - 自定义反代（若已配置）
 * - 自有 EdgeOne 反代（国内可达；token 经 query 注入，全部为无预检简单请求）
 * - 官方直连
 * - 公共只读代理（仅 allowPublicProxy 时，如公开仓库的 GET 读取）
 */
export function buildEndpoints(
  path: string,
  allowPublicProxy: boolean,
  token: string
): EndpointPlan[] {
  const official = `${DEFAULT_API_BASE}${path}`;
  const custom = getAPIBase();
  const plans: EndpointPlan[] = [];
  if (custom !== DEFAULT_API_BASE) {
    plans.push({ url: `${custom}${path}`, kind: "custom", withAuth: true });
  }
  plans.push({
    url: edgeProxyUrl(path, token, false),
    kind: "edge-proxy",
    withAuth: false,
  });
  plans.push({ url: official, kind: "official", withAuth: true });
  if (allowPublicProxy) {
    for (const wrap of PUBLIC_READ_PROXIES) {
      plans.push({
        url: wrap(official),
        kind: "public-proxy",
        withAuth: false,
      });
    }
  }
  return plans;
}

/** 单次请求超时：直连被阻断（丢包/重置）时避免长时间挂起 */
const ATTEMPT_TIMEOUT_MS = 10000;

/**
 * 按候选端点链依次请求：单个端点内网络异常重试 1 次（延迟 800ms），
 * 整条链全部失败才抛最后异常。
 * - HTTP 状态错误不重试、不换端点（端点可达，响应是真实结果）；
 * - 例外：公共代理返回 401/403/429/5xx 视为代理自身拒绝（如 corsproxy
 *   要求 key）而非 GitHub 的真实答复，换下一个候选继续；
 * - EdgeOne 反代：全部走「无自定义头的简单请求」规避预检死锁
 *   （网关 Cookie 不随预检发送，带 Authorization/PUT 必预检必失败），
 *   写请求 PUT → POST + _method=PUT 由函数转换，token 经 query 注入。
 */
export async function fetchFromEndpoints(
  path: string,
  init: RequestInit,
  allowPublicProxy: boolean,
  token: string
): Promise<{ res: Response; kind: EndpointKind }> {
  let lastErr: unknown;
  for (const plan of buildEndpoints(path, allowPublicProxy, token)) {
    let url = plan.url;
    let fetchInit: RequestInit = {
      ...init,
      headers: plan.withAuth ? init.headers : undefined,
      credentials: plan.kind === "edge-proxy" ? "include" : "same-origin",
      signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
    };
    if (plan.kind === "edge-proxy") {
      // 无预检改造：PUT 转 POST+_method=PUT，丢弃全部自定义头
      const asPut = (init.method ?? "GET").toUpperCase() === "PUT";
      url = edgeProxyUrl(path, token, asPut);
      fetchInit = {
        method: asPut ? "POST" : init.method,
        body: init.body,
        credentials: "include",
        signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
      };
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(url, fetchInit);
        if (plan.kind === "public-proxy" && !res.ok && res.status !== 404) {
          // 代理自身拒绝/限流，不是 GitHub 的答复 → 换下一个候选
          lastErr = new Error(`public proxy HTTP ${res.status}`);
          break;
        }
        return { res, kind: plan.kind };
      } catch (err) {
        lastErr = err;
        if (attempt === 0) {
          await new Promise(resolve => setTimeout(resolve, 800));
        }
      }
    }
  }
  throw lastErr;
}

function probeLabel(plan: EndpointPlan): string {
  return ENDPOINT_LABELS[plan.kind];
}

async function probeOne(plan: EndpointPlan, suffix: string): Promise<string> {
  try {
    const res = await fetch(plan.url, {
      // EdgeOne 反代需跨域携带网关 Cookie 才能被平台网关放行
      credentials: plan.kind === "edge-proxy" ? "include" : "same-origin",
      signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
    });
    return `${probeLabel(plan)}：${res.ok ? "✓ 可达" : `✗ HTTP ${res.status}`}${suffix}`;
  } catch {
    return `${probeLabel(plan)}：✗ 网络不通${suffix}`;
  }
}

/**
 * 连通性自检（登录对话框「测试网络」按钮）：
 * - 先预热 EdgeOne 网关 Cookie，再逐端点 GET /zen 匿名探测可达性；
 * - 若输入了凭据，再对携带凭据的端点（自定义反代/官方/EdgeOne）测
 *   GET /user，同时验证凭据本身（token 绝不发往公共代理）。
 */
export async function probeEndpoints(token: string): Promise<string[]> {
  const lines: string[] = [];
  await warmEdgeProxy();
  for (const plan of buildEndpoints("/zen", true, "")) {
    lines.push(await probeOne(plan, "（匿名连通性）"));
  }
  if (token) {
    for (const plan of buildEndpoints("/user", false, token)) {
      try {
        // EdgeOne 端点经 query 注入 token（无预检），其余端点走 Authorization 头
        const url =
          plan.kind === "edge-proxy"
            ? edgeProxyUrl("/user", token, false)
            : plan.url;
        const res = await fetch(url, {
          headers: plan.kind === "edge-proxy" ? undefined : authHeaders(token),
          credentials: plan.kind === "edge-proxy" ? "include" : "same-origin",
          signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
        });
        lines.push(
          `${probeLabel(plan)} + 凭据校验：${res.ok ? "✓ 通过" : `✗ HTTP ${res.status}`}`
        );
      } catch {
        lines.push(`${probeLabel(plan)} + 凭据校验：✗ 网络不通`);
      }
    }
  }
  return lines;
}

/** 平台接口通用请求头（contracts/github-contents-api.md） */
export function authHeaders(token: string): HeadersInit {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
}

export type VerifyResult =
  | { ok: true; login: string }
  | { ok: false; reason: string; network?: boolean };

/** 身份校验：GET /user → login 与配置 owner 比对（FR-003） */
export async function verifyToken(token: string): Promise<VerifyResult> {
  let res: Response;
  try {
    res = (
      await fetchFromEndpoints(
        "/user",
        { headers: authHeaders(token) },
        false,
        token
      )
    ).res;
  } catch {
    return {
      ok: false,
      network: true,
      reason:
        "网络异常，身份校验失败：凭据校验必须直达 api.github.com 或自建反代，可在登录对话框「API 地址」填入自建反代地址",
    };
  }
  if (res.status === 401) {
    return { ok: false, reason: "凭据无效或已过期" };
  }
  if (!res.ok) {
    return { ok: false, reason: `身份校验失败：HTTP ${res.status}` };
  }
  let login: unknown;
  try {
    login = (await res.json()).login;
  } catch {
    return { ok: false, reason: "身份校验响应解析失败" };
  }
  if (typeof login !== "string" || login.length === 0) {
    return { ok: false, reason: "身份校验响应缺少账号信息" };
  }
  if (login !== EDITOR_CONFIG.owner) {
    return {
      ok: false,
      reason: `该账号（${login}）不是站点仓库所有者`,
    };
  }
  return { ok: true, login };
}

function writeSession(session: OwnerSession): void {
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  } catch {
    /* 隐私模式等场景忽略（与 route.ts 一致） */
  }
}

/** 读取本地会话（不做网络校验）；owner 态判断统一走此函数 */
export function getSession(): OwnerSession | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<OwnerSession>;
    if (
      parsed &&
      typeof parsed.token === "string" &&
      parsed.token.length > 0 &&
      typeof parsed.login === "string" &&
      parsed.login === EDITOR_CONFIG.owner
    ) {
      return parsed as OwnerSession;
    }
    return null;
  } catch {
    return null;
  }
}

export function saveSession(token: string, login: string): void {
  writeSession({ token, login, verifiedAt: new Date().toISOString() });
}

export function clearSession(): void {
  try {
    localStorage.removeItem(SESSION_KEY);
  } catch {
    /* 忽略 */
  }
}

/**
 * 会话恢复：页面加载时轻量复核（FR-010）。
 * 凭据失效/账号不符/伪造数据 → 清除会话降级为访客态；
 * 纯网络失败 → 保留本地会话（瞬时抖动不应强制重新登录，
 * 后续请求会真实报错；凭据真失效时保存流程会再校验并处理）。
 */
export async function restoreSession(): Promise<OwnerSession | null> {
  const session = getSession();
  if (!session) return null;
  const result = await verifyToken(session.token);
  if (result.ok || result.network) return session;
  clearSession();
  return null;
}
