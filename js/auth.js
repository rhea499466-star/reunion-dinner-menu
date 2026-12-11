/* auth.js — 登录：回调分发器（早于路由守卫）+ 微信 OAuth + 手机号验证码 */
(function () {
  const cloud = window.NYCloud
  const data = window.NYData

  function currentQuery() {
    return window.location.search || ''
  }

  /**
   * 回调分发器：启动时无条件调用一次，且必须早于任何路由守卫。
   * code 是一次性的，守卫先把页面拆掉、URL 上的 code 就丢了，会表现为「转一圈又回到登录页」。
   */
  async function handleCallback() {
    const q = currentQuery()
    const hasCode = /[?&]code=/.test(q)
    const hasError = /[?&]error=/.test(q)
    if (!hasCode && !hasError) return { handled: false, session: await data.getSession() }

    const providerMatch = q.match(/[?&]provider=([^&]+)/)
    const provider = providerMatch ? decodeURIComponent(providerMatch[1]) : ''

    let res
    if (provider === 'wechat') {
      // 微信登录已移除：不再支持，直接报错落到登录页
      res = { data: null, error: { message: '微信登录已停用，请用手机号登录' } }
    } else {
      // workbuddy / 缺省：WorkBuddy 统一登录回调（PKCE）
      res = await cloud.auth.handleWorkBuddyCallback(q)
    }

    // 成功后清掉 URL 上的 code/state/provider，但保留 hash 与业务参数（防刷新重放已用过的 code）
    if (res && res.data) {
      const url = new URL(window.location.href)
      for (const k of ['code', 'state', 'provider']) url.searchParams.delete(k)
      window.history.replaceState(null, '', url.toString())
      return { handled: true, session: res.data, error: null }
    }

    // 有 code/error 但兑换失败：展示错误，不伪造会话
    const errMsg = (res && res.error && res.error.message) || '登录失败，请重试'
    // 清掉失效参数，避免刷新反复报错
    const url = new URL(window.location.href)
    for (const k of ['code', 'state', 'provider']) url.searchParams.delete(k)
    window.history.replaceState(null, '', url.toString())
    return { handled: true, session: null, error: { message: errMsg } }
  }

  /**
   * 手机号验证码：一体式发码 + 验码。
   * 返回 { challenge } —— 调 challenge.verify({ token }) 完成登录/注册（上游自动判断）。
   */
  async function sendPhoneCode(phone) {
    const { data: challenge, error } = await cloud.auth.signInWithOtp({
      phone: phone,
    })
    if (error) return { challenge: null, error: error }
    return { challenge: challenge, error: null }
  }

  /**
   * 恢复会话 + 我的成员资料。
   * 返回 { session, member, uid }
   */
  async function restoreSession() {
    const session = await data.getSession()
    if (!session) return { session: null, member: null, uid: null }
    const uid = session.user && session.user.id ? String(session.user.id) : null
    if (!uid) return { session: session, member: null, uid: null }
    const { data: member } = await data.getMember(uid)
    return { session: session, member: member, uid: uid }
  }

  async function signOut() {
    try {
      await cloud.auth.signOut()
    } catch (e) {
      /* 忽略 */
    }
  }

  window.NYAuth = { handleCallback, sendPhoneCode, restoreSession, signOut }
})()
