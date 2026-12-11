/* cloud.js — 云客户端初始化（配置全部来自 publicConfig，禁止硬编码） */
(function () {
  const cfg = window.PUBLIC_CONFIG
  const cloud = window.WorkBuddyCloud.createWorkBuddyCloud({
    endpoint: cfg.endpoint,
    publishableKey: cfg.publishableKey,
    oauthRelayBaseUrl: cfg.oauthRelayBaseUrl,
  })

  // ── 存储上传 CORS 修复 ─────────────────────────────────────────────
  // SDK 2.112.3 的存储模块会硬编码两个请求头：
  //   1) fileApi.headers['x-client-info'] = 'storage-js/2.112.3'
  //   2) POST 上传时额外加 'x-upsert'
  // 托管服务端点的 CORS 白名单（Access-Control-Allow-Headers）不含这两个头，
  // 于是预检(preflight)失败 → 上传/签名/删除全部报 "Failed to fetch"。
  // 这里在创建客户端后统一剥离，鉴权头(Authorization)等合法头不受影响。
  try {
    const fa = cloud.storage && cloud.storage.fileApi
    if (fa) {
      if (fa.headers) {
        delete fa.headers['x-client-info']
        delete fa.headers['X-Client-Info']
      }
      if (typeof fa.fetch === 'function' && !fa.__nyFetchPatched) {
        const rawFetch = fa.fetch
        fa.fetch = function (url, init) {
          if (init && init.headers && typeof init.headers === 'object' &&
              !Array.isArray(init.headers) &&
              !(typeof Headers !== 'undefined' && init.headers instanceof Headers)) {
            for (const k of Object.keys(init.headers)) {
              const low = k.toLowerCase()
              if (low === 'x-client-info' || low === 'x-upsert') delete init.headers[k]
            }
          }
          return rawFetch.call(this, url, init)
        }
        fa.__nyFetchPatched = true
      }
    }
  } catch (e) {
    // 修复逻辑本身失败不应阻断应用启动，仅记录
    console.warn('[storage-cors] 修复初始化失败', e)
  }

  window.NYCloud = cloud
})()
