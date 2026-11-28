# Bug 存档：编辑器长期不可用的真正根因 — Contents API 路径缺失 owner 段

日期：2026-11-28 ｜ 类型：**bug**（终局根因） ｜ 分支：`master`

## 用户原始 query

> 你给我测试下，用浏览器测试，给我一个可用的，能编辑的版本哈。别让我自己操作了
> （前情：多轮反馈「编辑功能还是不能用，报错：网络请求失败」）

## 根因分析（浏览器实测定位）

用 agent-browser 真实浏览器 + `network requests` 抓包对比，发现：

1. **真正根因**：`save.ts` 里 Contents API 路径写成了
   `/repos/${EDITOR_CONFIG.repo}/contents/...`，缺少 owner 段——实际请求打到了
   `api.github.com/repos/LukeChou166.github.io/contents/...`（GitHub 404）。
   正确路径是 `/repos/LukeChou166/LukeChou166.github.io/contents/...`。
   该缺陷自编辑器首个提交 `07fe5e5` 就存在（`git log -S` 追溯确认），即
   **编辑器的读/写从未真正成功过**；
2. 404 导致 CORS 预检失败 → `fetch` 抛异常 → 被误报为「网络请求失败，
   直连不稳定」，误导了两轮网络方向的修复（重试、反代、回退链）；
3. 次要发现：直连请求经浏览器代理（ClashX）确实存在间歇性抖动，
   但多数窗口是通的；「每次点编辑都失败」主要是根因 1；
4. 测试中另发现并修复：加载编辑器的请求链最长约 21 秒（重试），
   期间重复点击会触发**过期请求结果覆盖新界面**的竞态——已加
   `editSeq` 序号守卫，过期结果一律丢弃。

## 修复方案

1. `save.ts` 两处 API 路径补上 owner 段：`/repos/${owner}/${repo}/contents/...`；
2. `editor.ts`：`startEditing` 增加 `editSeq` 会话序号守卫，
   `onCancel`/`signOutOwner` 时递增使在途请求失效；
3. `auth.ts`：按用户决策回退为纯 GitHub 直连（自定义反代可选 → 官方直连），
   保留 10s 超时、网络异常重试、`restoreSession` 网络失败不清会话、
   登录对话框「测试网络」探测按钮。

## 过程中尝试并放弃的方案（留档）

- EdgeOne Makers 反代：平台网关用 eo_token Cookie 放行，但
  ① CORS 预检不携带 Cookie → 带自定义头/PUT 的请求必失败；
  ② 测试浏览器拦截第三方 Cookie（含 Partitioned/CHIPS）；
  ③ 网关 token 每次部署轮换且疑似 3 小时过期 → 不适合长期 API 基址；
- 公共只读 CORS 代理（corsproxy.io/allorigins/codetabs/cors.lol）：
  可用性差（401/522/超时），且写入不适用 → 移除；
- CloudBase：账号未开通，最低套餐 39.9 元/月 → 用户放弃。

## 涉及文件与行号

- `site-src/src/scripts/reader/editor/save.ts:71`（读取路径）、
  `save.ts:172`（写入路径）— 补 owner 段
- `site-src/src/scripts/reader/editor/editor.ts` — `editSeq` 守卫
- `site-src/src/scripts/reader/editor/auth.ts` — 直连请求层（重试+超时+探测）

## 验证命令与结果

```bash
cd site-src && npm run build   # astro check 0 errors
```

agent-browser 真实浏览器端到端（2026-11-28）：

1. 打开 `https://lukechou166.github.io/#/agent-papers/OpenHands_zh.md`
2. 所有者登录（gh CLI token）→ owner 界面出现
3. 点「编辑」→ 编辑器打开，textarea 载入章节原文 ✅
4. 点「保存」→ 「已保存并提交」✅
5. 远端确认：`git fetch` 后 `origin/master` 出现真实提交
   `122926a edit(book): update agent-papers/OpenHands_zh.md via web editor` ✅

## 备注

- 网络层保留的防御：10s 超时、重试 ×2、会话失败不清除；
- 若直连未来仍频繁抖动，可用方案：自建 Cloudflare Worker 反代
  （指南见 `doc/proxy/github-api-worker/`，Cloudflare 免费额度 10 万次/天）
  填入登录对话框「API 地址」即可，代码已支持。
