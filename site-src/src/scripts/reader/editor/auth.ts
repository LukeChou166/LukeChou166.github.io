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

/* ---------------- GitHub API 请求层（官方直连 + 自动重试 + 超时） ---------------- */

/** 单次请求超时：直连被阻断（丢包/重置）时避免长时间挂起 */
const ATTEMPT_TIMEOUT_MS = 10000;

/**
 * 生成候选端点链（按优先级）：
 * - 自定义反代（若已在登录对话框配置，存 localStorage reader:gh-api-base）
 * - 官方直连 api.github.com
 */
function buildEndpoints(path: string): string[] {
  const custom = getAPIBase();
  const endpoints: string[] = [];
  if (custom !== DEFAULT_API_BASE) {
    endpoints.push(`${custom}${path}`);
  }
  endpoints.push(`${DEFAULT_API_BASE}${path}`);
  return endpoints;
}

/**
 * 按候选端点链依次请求：单个端点内网络异常重试 1 次（延迟 800ms），
 * 整条链全部失败才抛最后异常。HTTP 状态错误不重试、不换端点
 * （说明端点可达，响应是真实结果）。PUT 幂等（固定 sha），
 * 重复成功只是同一提交。
 */
export async function fetchFromEndpoints(
  path: string,
  init: RequestInit
): Promise<Response> {
  let lastErr: unknown;
  for (const url of buildEndpoints(path)) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await fetch(url, {
          ...init,
          signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
        });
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

async function probeOne(label: string, url: string): Promise<string> {
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
    });
    return `${label}：${res.ok ? "✓ 可达" : `✗ HTTP ${res.status}`}`;
  } catch {
    return `${label}：✗ 网络不通`;
  }
}

/**
 * 连通性自检（登录对话框「测试网络」按钮）：
 * - 匿名 GET /zen 逐端点探测可达性；
 * - 若输入了凭据，再测 GET /user（携带 Authorization）验证凭据本身。
 */
export async function probeEndpoints(token: string): Promise<string[]> {
  const lines: string[] = [];
  const custom = getAPIBase();
  const zenTargets: [string, string][] = [];
  if (custom !== DEFAULT_API_BASE) {
    zenTargets.push(["自定义反代", `${custom}/zen`]);
  }
  zenTargets.push(["官方 api.github.com", `${DEFAULT_API_BASE}/zen`]);
  for (const [label, url] of zenTargets) {
    lines.push(await probeOne(label, url));
  }
  if (token) {
    const userTargets: [string, string][] = [];
    if (custom !== DEFAULT_API_BASE) {
      userTargets.push(["自定义反代", `${custom}/user`]);
    }
    userTargets.push(["官方 api.github.com", `${DEFAULT_API_BASE}/user`]);
    for (const [label, url] of userTargets) {
      try {
        const res = await fetch(url, {
          headers: authHeaders(token),
          signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
        });
        lines.push(
          `${label} + 凭据校验：${res.ok ? "✓ 通过" : `✗ HTTP ${res.status}`}`
        );
      } catch {
        lines.push(`${label} + 凭据校验：✗ 网络不通`);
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
    res = await fetchFromEndpoints("/user", { headers: authHeaders(token) });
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
