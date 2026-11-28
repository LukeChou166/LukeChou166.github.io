# Bug 存档：编辑器「网络请求失败」第二轮 — 读通道免部署回退 + 连通性探测

日期：2026-11-28 ｜ 类型：**bug**（延续 2026-11-07 两轮修复） ｜ 分支：`master`

## 用户原始 query

> https://lukechou166.github.io/#/agent-papers/OpenHands_zh.md 编辑功能还是不能用，报错：
> 无法获取远端文件信息：网络请求失败（已自动重试仍不通）：本网络到 api.github.com 直连不稳定，可在登录对话框填入自建反代地址
> 请检查访问凭据的仓库范围与权限（细粒度 PAT 需勾选本仓库 + Contents: Read and write），或稍后重试。

## 根因分析

- 前两轮修复后链路仍是「官方直连 or 自建反代」二选一：用户未部署反代时，
  `api.github.com` 直连被阻断 → 编辑入口必挂；
- 另一个可用事实被忽略：**站点仓库是公开仓库**，`GET /repos/.../contents/...`
  无需凭据即可访问（匿名 60 次/小时限流对编辑器场景足够）；
- 代码缺陷：
  1. 读通道没有匿名回退路径；
  2. 失败文案固定暗示「检查 PAT 权限」，但实际是网络层 `fetch` 抛异常，
     与凭据无关，误导排查方向；
  3. 请求无超时，直连被丢包阻断时长时间挂起。

## 修复方案

1. **多端点回退链**（`auth.ts` `buildEndpoints`/`fetchFromEndpoints`）：
   - 带凭据操作（校验身份 / PUT 保存）：自定义反代（若配置）→ 官方直连；
   - 公开仓库读操作（`fetchRemoteMeta`）：自定义反代 → 官方直连 →
     **公共只读 CORS 代理**（corsproxy.io → allorigins，匿名转发，
     **绝不携带 Authorization**，token 不经第三方）；
   - 每端点网络异常重试 1 次（延迟 800ms），整条链全败才报错；
   - 每次请求 10s 超时（`AbortSignal.timeout`）。
2. **连通性探测**（登录对话框新增「测试网络」按钮，`probeEndpoints`）：
   - 匿名 GET /zen 逐端点探测（可达性）；
   - 若输入了凭据，再测 GET /user（凭据有效性），token 只发往
     自定义反代/官方，不发公共代理。
3. **错误文案分流**：`fetchRemoteMeta` 失败带 `network` 标记，
   编辑界面据此展示「Cloudflare Worker 反代部署指南」链接；
   保存（PUT）失败文案明确说明公共代理不适用于带凭据写入。

## 涉及文件与行号

- `site-src/src/scripts/reader/editor/auth.ts` — `buildEndpoints`/
  `fetchFromEndpoints`/`probeEndpoints` 新增；`fetchWithRetry`/`apiUrl`
  直连单点逻辑移除；`verifyToken` 改走端点链
- `site-src/src/scripts/reader/editor/save.ts` — `fetchRemoteMeta` 接入
  回退链（允许公共只读代理，`network` 标记）；`saveFile` PUT 仅走
  自定义反代/官方，失败文案改为写入专用指引
- `site-src/src/scripts/reader/editor/editor.ts` — 登录对话框新增
  「测试网络」按钮（`doProbe`）；编辑入口网络失败时展示反代指南链接
- `site-src/src/pages/index.astro` — `.reader-owner-dialog-btns` 样式

## 验证命令与结果

```bash
cd site-src && npm run build   # astro check 0 errors，构建+pagefind 通过
```

效果预期：
- 未部署反代：点「编辑」→ 读通道经公共代理回退，多数情况可打开编辑器；
  「保存」仍需自建反代（凭据不进第三方，这是刻意的安全边界）；
- 登录对话框「测试网络」可逐端点定位是网络不通还是凭据无效。

## 用户侧后续动作

1. 硬刷新站点（新 bundle hash `CS1bfVl7`），重试「编辑」；
2. 点登录对话框「测试网络」确认各端点状态；若读通道也不通，
   按 `doc/proxy/github-api-worker/README.md` 部署反代（同时解锁保存）；
3. 注意 `*.workers.dev` 域名国内也可能被阻断，必要时绑定自定义域名。
