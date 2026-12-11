/* app.js — 单页应用：哈希路由 + 视图渲染 + 全局状态 */
(function () {
  const data = window.NYData
  const auth = window.NYAuth
  const vm = window.NYView
  const storage = window.NYStorage
  const poster = window.NYPoster

  /* ================= 全局状态 ================= */
  const state = {
    session: null,
    member: null,
    uid: null,
    snapshot: null,
    urlMap: {},
    urlExp: {}, // image_path -> 签名 URL 过期时间戳（复用，避免重复签名/重复下载）
    snapshotAt: 0, // 上次拉取快照的时间戳
    snapshotDirty: false, // 写操作后置 true，强制重拉
    route: '',
    chefChecked: {}, // 主厨后台勾选状态（跨刷新保留）
    pollTimer: null,
  }

  // 快照缓存有效期：这段时间内切 tab 直接用内存数据，不再打网络
  const SNAPSHOT_TTL = 30000
  // 签名 URL 提前量：距过期不足 60s 才重签
  const SIGN_REFRESH_MARGIN = 60 * 1000

  /** 写操作成功后调用：让缓存失效，下次渲染重新拉最新数据 */
  function markDirty() {
    state.snapshotDirty = true
  }

  /** 仅在「没有可用缓存」时才画加载占位，避免切 tab 闪一下"加载中" */
  function showLoadingIfCold(tab) {
    if (state.snapshot && !state.snapshotDirty) return
    setHTML('<div class="page"><div class="state"><span class="state-title">加载中…</span></div></div>' + tabbarHTML(tab))
  }

  const BADGE_KEY = 'ny-menu-read-orders:wbapp_Ls1V80FshBBWoQVNQz5MK4'

  /* ================= toast / modal ================= */
  let lastToastAt = 0
  let lastToastText = ''
  function toast(text) {
    const now = Date.now()
    if (text === lastToastText && now - lastToastAt < 500) return // 500ms 内去重
    lastToastAt = now
    lastToastText = text
    const el = document.getElementById('toast')
    el.textContent = text
    el.classList.remove('hidden')
    clearTimeout(toast._t)
    toast._t = setTimeout(() => el.classList.add('hidden'), 2200)
  }

  function showModal(html) {
    document.getElementById('modal-body').innerHTML = html
    document.getElementById('modal-mask').classList.remove('hidden')
  }
  function closeModal() {
    document.getElementById('modal-mask').classList.add('hidden')
  }

  /* ================= 路由 ================= */
  const ROUTES = {
    login: renderLogin,
    menu: renderMenu,
    mine: renderMine,
    chef: renderChef,
    'chef-dishes': renderChefDishes,
    'chef-dish-edit': renderDishEdit,
    'chef-config': renderChefConfig,
    final: renderFinal,
    poster: renderPoster,
  }

  function parseHash() {
    const h = (window.location.hash || '').replace(/^#\/?/, '')
    const [path, qs] = h.split('?')
    const params = {}
    if (qs) {
      for (const kv of qs.split('&')) {
        const [k, v] = kv.split('=')
        if (k) params[k] = decodeURIComponent(v || '')
      }
    }
    return { path: path || 'menu', params: params }
  }

  function navigate(path) {
    window.location.hash = '#/' + path
  }

  async function route() {
    stopPoll()
    const { path, params } = parseHash()
    state.route = path

    // 登录闸门：除登录页外都必须已登录
    if (!state.session && path !== 'login') {
      navigate('login')
      return
    }
    if (state.session && path === 'login') {
      navigate('menu')
      return
    }

    const fn = ROUTES[path] || renderMenu
    await fn(params)
  }

  /* ================= 数据加载 ================= */
  /**
   * 拉取快照。默认走缓存：
   *  - 30s 内且未被写操作标脏 → 直接复用内存数据，0 网络开销
   *  - force=true（首次/写后/轮询）→ 真正拉一次
   */
  async function loadSnapshot(opts) {
    const force = opts && opts.force
    const fresh = state.snapshot && !state.snapshotDirty &&
      Date.now() - state.snapshotAt < SNAPSHOT_TTL
    if (!force && fresh) return true

    const res = await data.loadSnapshot()
    if (res.error) {
      // 有旧数据时降级用旧数据，不打断页面
      if (state.snapshot) return true
      toast(res.error.message || '加载失败，请重试')
      return false
    }
    state.snapshot = res.data
    state.snapshotAt = Date.now()
    state.snapshotDirty = false
    return true
  }

  /**
   * 为快照里的菜品图片批量签名。
   * 关键优化：签名 URL 有效 1 小时，这里缓存并复用，
   * 只对「没有 URL」或「快过期」的图片重签 —— 避免每次切 tab
   * 都生成新 URL 导致所有图片重新下载（这是卡顿主因）。
   */
  async function signSnapshotImages() {
    if (!state.snapshot) return
    const now = Date.now()
    const need = []
    for (const d of state.snapshot.dishes) {
      const p = d.image_path
      if (!p) continue
      const exp = state.urlExp[p]
      if (!state.urlMap[p] || !exp || exp - now < SIGN_REFRESH_MARGIN) need.push(p)
    }
    if (need.length === 0) return

    const res = await storage.signImages(need, 3600)
    const map = res.data || {}
    for (const p of need) {
      if (map[p]) {
        state.urlMap[p] = map[p]
        state.urlExp[p] = now + 3600 * 1000
      }
    }
  }

  /* ================= 未读角标 ================= */
  function unreadCount() {
    if (!state.snapshot || !state.member || !state.member.is_chef) return 0
    const total = state.snapshot.orders.length
    let last = 0
    try {
      last = parseInt(localStorage.getItem(BADGE_KEY) || '0', 10) || 0
    } catch (e) { /* 忽略 */ }
    return Math.max(0, total - last)
  }

  function markOrdersRead() {
    if (!state.snapshot) return
    try {
      localStorage.setItem(BADGE_KEY, String(state.snapshot.orders.length))
    } catch (e) { /* 忽略 */ }
  }

  /* ================= 轮询 ================= */
  function startPoll() {
    stopPoll()
    state.pollTimer = setInterval(async () => {
      if (document.hidden) return
      const ok = await loadSnapshot({ force: true })
      if (ok) {
        await signSnapshotImages()
        updateTabBadge()
        // 当前在主厨页时静默重渲染，保留勾选
        if (state.route === 'chef') renderChef({ silent: true })
      }
    }, 30000)
  }
  function stopPoll() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer)
      state.pollTimer = null
    }
  }

  function updateTabBadge() {
    const badge = document.getElementById('tab-badge-chef')
    if (!badge) return
    const n = unreadCount()
    if (n > 0) {
      badge.textContent = n > 99 ? '99+' : String(n)
      badge.classList.remove('hidden')
    } else {
      badge.classList.add('hidden')
    }
  }

  /* ================= 布局骨架 ================= */
  function tabbarHTML(active) {
    const unread = unreadCount()
    const isChef = state.member && state.member.is_chef
    return (
      '<nav class="tabbar">' +
      '<a class="tabbar-item' + (active === 'menu' ? ' active' : '') + '" href="#/menu">' +
      '<span class="tabbar-icon">🍲</span>菜单</a>' +
      (isChef
        ? '<a class="tabbar-item' + (active === 'chef' ? ' active' : '') + '" href="#/chef">' +
          '<span class="tabbar-icon">📋</span>后台' +
          '<span id="tab-badge-chef" class="tabbar-badge' + (unread > 0 ? '' : ' hidden') + '">' +
          (unread > 99 ? '99+' : unread) + '</span></a>'
        : '') +
      '<a class="tabbar-item' + (active === 'final' ? ' active' : '') + '" href="#/final">' +
      '<span class="tabbar-icon">🧧</span>年夜饭</a>' +
      '<a class="tabbar-item' + (active === 'mine' ? ' active' : '') + '" href="#/mine">' +
      '<span class="tabbar-icon">👤</span>我的</a>' +
      '</nav>'
    )
  }

  function setHTML(html) {
    document.getElementById('app').innerHTML = html
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
  }

  /* ================= 视图：登录 ================= */
  function renderLogin(params) {
    const errMsg = params && params.err ? decodeURIComponent(params.err) : ''
    setHTML(
      '<div class="page">' +
      '<div class="login-card">' +
      '<span class="login-title">年夜饭</span>' +
      '<span class="login-sub">登录后就能点你想吃的菜，<br>主厨确认后会告诉你哪些菜会做。</span>' +
      '<div class="form-row"><input id="phone" class="form-input" type="tel" maxlength="11" placeholder="手机号"></div>' +
      '<div class="form-row form-code-row">' +
      '<input id="phone-code" class="form-input" type="tel" maxlength="6" placeholder="验证码">' +
      '<button id="btn-send-code" class="btn-small">获取验证码</button>' +
      '</div>' +
      '<button id="btn-phone-login" class="btn-primary">登录</button>' +
      (errMsg ? '<span class="error-text">' + esc(errMsg) + '</span>' : '') +
      '</div>' +
      '</div>'
    )

    let challenge = null
    document.getElementById('btn-send-code').addEventListener('click', async () => {
      const phone = document.getElementById('phone').value.trim()
      if (!/^1\d{10}$/.test(phone)) {
        toast('请输入 11 位手机号')
        return
      }
      const btn = document.getElementById('btn-send-code')
      btn.disabled = true
      const res = await auth.sendPhoneCode(phone)
      if (res.error || !res.challenge) {
        btn.disabled = false
        toast((res.error && res.error.message) || '发送失败，请重试')
        return
      }
      challenge = res.challenge
      let sec = 60
      btn.textContent = sec + 's 后重发'
      const t = setInterval(() => {
        sec--
        if (sec <= 0) {
          clearInterval(t)
          btn.disabled = false
          btn.textContent = '获取验证码'
        } else {
          btn.textContent = sec + 's 后重发'
        }
      }, 1000)
      toast('验证码已发送')
    })

    document.getElementById('btn-phone-login').addEventListener('click', async () => {
      const phone = document.getElementById('phone').value.trim()
      const code = document.getElementById('phone-code').value.trim()
      if (!challenge) {
        toast('请先获取验证码')
        return
      }
      if (!code) {
        toast('请输入验证码')
        return
      }
      const btn = document.getElementById('btn-phone-login')
      btn.disabled = true
      const res = await challenge.verify({ token: code })
      btn.disabled = false
      if (res.error || !res.data) {
        toast((res.error && res.error.message) || '登录失败，请检查验证码')
        return
      }
      await afterLogin()
    })
  }

  /** 登录成功后的统一处理：恢复资料 → 填称呼（首次）→ 进菜单 */
  async function afterLogin() {
    const restored = await auth.restoreSession()
    state.session = restored.session
    state.uid = restored.uid
    state.member = restored.member
    if (!state.member) {
      showNameModal()
      return
    }
    navigate('menu')
    route()
  }

  /** 首次进入填称呼 */
  function showNameModal() {
    showModal(
      '<div class="modal-title">你怎么称呼？</div>' +
      '<div class="form-row">' +
      '<input id="modal-name" class="form-input" maxlength="10" placeholder="爸爸 / 妈妈 / 妹妹">' +
      '</div>' +
      '<div class="modal-actions">' +
      '<button id="modal-name-ok" class="btn-primary">确定</button>' +
      '</div>'
    )
    const ok = async () => {
      const name = document.getElementById('modal-name').value.trim()
      if (!name) {
        toast('请填一个称呼')
        return
      }
      const res = await data.upsertProfile(name)
      if (res.error) {
        toast(res.error.message || '保存失败，请重试')
        return
      }
      state.member = res.data
      closeModal()
      navigate('menu')
      route()
    }
    document.getElementById('modal-name-ok').addEventListener('click', ok)
  }

  /* ================= 视图：菜单 ================= */
  async function renderMenu() {
    showLoadingIfCold('menu')
    updateTabBadge()
    const ok = await loadSnapshot()
    if (!ok) {
      setHTML(
        '<div class="page"><div class="state"><span class="state-title">加载失败</span>请检查网络后重试</div></div>' +
        tabbarHTML('menu')
      )
      return
    }
    await signSnapshotImages()
    updateTabBadge()

    const groups = vm.buildGroups(state.snapshot, state.urlMap, state.uid, true)
    const cfg = state.snapshot.config || {}
    const finalized = !!cfg.finalized_at

    let main = ''
    if (groups.length === 0) {
      main = '<div class="state"><span class="state-title">菜单还是空的</span>等主厨添加菜品后再来</div>'
    } else {
      // 侧边分类导航：只展示已有可选菜品的分类
      let side = ''
      for (const g of groups) {
        side +=
          '<button class="menu-side-item" data-cat="cat-' + g.categoryId + '">' +
          esc(g.categoryName) + '</button>'
      }

      let dishes = ''
      for (const g of groups) {
        dishes += '<div class="menu-cat-title" id="cat-' + g.categoryId + '">' + esc(g.categoryName) + '</div>'
        for (const d of g.dishes) {
          const img = d.imgUrl
            ? '<img class="dish-img" src="' + esc(d.imgUrl) + '" data-path="' + esc(d.imagePath) + '" alt="">'
            : '<div class="dish-img-placeholder">' + esc(d.initial) + '</div>'
          const orderers = d.orderCount > 0
            ? '<span class="dish-orderers">' + d.orderCount + ' 人点 · ' + esc(d.orderersText) + '</span>'
            : '<span class="dish-orderers"></span>'
          const btn = finalized
            ? ''
            : '<button class="btn-small dish-toggle' + (d.orderedByMe ? ' ordered' : '') + '" data-dish="' + d.id + '">' +
              (d.orderedByMe ? '已点 ✓' : '我想吃这道') + '</button>'
          dishes +=
            '<div class="dish-card">' + img +
            '<div class="dish-body">' +
            '<div class="dish-name">' + esc(d.name) + '</div>' +
            (d.description ? '<div class="dish-desc">' + esc(d.description) + '</div>' : '') +
            '<div class="dish-footer">' + orderers + btn + '</div>' +
            '</div></div>'
        }
      }

      main =
        '<div class="menu-layout">' +
        '<aside class="menu-side">' + side + '</aside>' +
        '<main class="menu-main">' + dishes + '</main>' +
        '</div>'
    }

    const lunarLine = [cfg.lunar_date, (cfg.solar_date || '').split('T')[0]].filter(Boolean).join(' · ')
    setHTML(
      '<div class="page">' +
      '<div class="menu-hero">' +
      '<div class="menu-hero-title">' + esc(cfg.title || '年夜饭') + '</div>' +
      (lunarLine ? '<div class="menu-hero-lunar">' + esc(lunarLine) + '</div>' : '') +
      '<div class="menu-hero-rule"><span>◆</span></div>' +
      '</div>' +
      main +
      '</div>' +
      tabbarHTML('menu')
    )
    updateTabBadge()

    // 侧栏点击滚动定位 + 选中态
    const sideItems = document.querySelectorAll('.menu-side-item')
    sideItems.forEach((el) => {
      el.addEventListener('click', () => {
        sideItems.forEach((x) => x.classList.remove('active'))
        el.classList.add('active')
        const target = document.getElementById(el.getAttribute('data-cat'))
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' })
      })
    })
    if (sideItems.length > 0) sideItems[0].classList.add('active')

    // 图片加载失败单张重签
    document.querySelectorAll('.dish-img').forEach((img) => {
      img.addEventListener('error', async () => {
        const path = img.getAttribute('data-path')
        if (!path || img._resigning) return
        img._resigning = true
        const res = await storage.resignOne(path)
        if (res.data) img.src = res.data
        img._resigning = false
      })
    })

    // 点菜 / 取消
    if (!finalized) {
      document.querySelectorAll('.dish-toggle').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const dishId = parseInt(btn.getAttribute('data-dish'), 10)
          const wasOrdered = btn.classList.contains('ordered')
          btn.disabled = true
          const res = wasOrdered
            ? await data.removeOrder(dishId, state.uid)
            : await data.addOrder(dishId)
          btn.disabled = false
          if (res.error) {
            toast(res.error.message || '操作失败，请重试')
            return
          }
          markDirty()
          toast(wasOrdered ? '已取消' : '已点上，主厨会看到')
          renderMenu()
        })
      })
    }
  }

  /* ================= 视图：我的 ================= */
  async function renderMine() {
    showLoadingIfCold('mine')
    updateTabBadge()
    const ok = await loadSnapshot()
    if (!ok) {
      setHTML('<div class="page"><div class="state"><span class="state-title">加载失败</span></div></div>' + tabbarHTML('mine'))
      return
    }
    await signSnapshotImages()

    const mine = vm.buildMine(state.snapshot, state.uid)
    const hasChef = state.snapshot.members.some((m) => m.is_chef)
    const isMeChef = state.member && state.member.is_chef

    let banner = ''
    if (mine.finalized) {
      banner =
        '<div class="notice-banner">菜单已定稿：' + mine.confirmedCount + ' 道菜会做，' +
        mine.skipList.length + ' 道菜不做。</div>'
    }

    const groups = []
    groups.push({ title: '会做', list: mine.doList, badge: 'badge-do', empty: '没有会做的菜' })
    groups.push({ title: '不做', list: mine.skipList, badge: 'badge-skip', empty: '没有不做的菜' })
    if (!mine.finalized) {
      groups.push({ title: '待主厨确认', list: mine.waitList, badge: 'badge-wait', empty: '还没有点菜，去菜单页看看吧' })
    }

    let groupsHTML = ''
    for (const g of groups) {
      if (mine.finalized && g.title === '待主厨确认') continue
      let rows = ''
      if (g.list.length === 0) {
        rows = '<div class="state" style="padding:16px 0;font-size:13px;">' + g.empty + '</div>'
      } else {
        for (const item of g.list) {
          rows +=
            '<div class="mine-item"><div>' +
            '<div class="mine-item-name">' + esc(item.name) + '</div>' +
            '<div class="mine-item-cat">' + esc(item.categoryName) + '</div>' +
            '</div><span class="badge ' + g.badge + '">' + g.title + '</span></div>'
        }
      }
      groupsHTML +=
        '<div class="mine-group-header">' + g.title +
        '<span class="mine-group-count">' + g.list.length + ' 道</span></div>' + rows
    }

    const chefEntry = isMeChef
      ? '<div class="section-title">主厨管理</div>' +
        '<div class="mine-actions"><button class="btn-ghost" id="btn-go-dishes">菜品管理（添加/编辑菜品）</button></div>' +
        '<div class="mine-actions"><button class="btn-ghost" id="btn-go-config">菜单信息设置</button></div>' +
        '<div class="mine-actions"><button class="btn-ghost" id="btn-go-chef">点单汇总 / 定稿</button></div>'
      : !hasChef
        ? '<div class="mine-actions"><button class="btn-ghost" id="btn-claim-chef">认领主厨</button></div>'
        : ''

    setHTML(
      '<div class="page">' +
      '<div class="mine-header">' +
      '<div class="mine-avatar">' + esc((state.member.display_name || '我').charAt(0)) + '</div>' +
      '<div class="mine-name">' + esc(state.member.display_name) + '</div>' +
      (isMeChef ? '<div class="mine-chef-tag">主厨</div>' : '') +
      '</div>' +
      banner +
      groupsHTML +
      chefEntry +
      '<div class="mine-actions logout-row"><button class="btn-text" id="btn-logout">退出登录</button></div>' +
      '</div>' +
      tabbarHTML('mine')
    )
    updateTabBadge()

    const claimBtn = document.getElementById('btn-claim-chef')
    if (claimBtn) {
      claimBtn.addEventListener('click', async () => {
        const res = await data.claimChef()
        if (res.error) {
          toast(res.error.message || '操作失败')
          return
        }
        toast('你现在是主厨了')
        const restored = await auth.restoreSession()
        state.member = restored.member
        renderMine()
      })
    }
    const goChef = document.getElementById('btn-go-chef')
    if (goChef) goChef.addEventListener('click', () => navigate('chef'))
    const goDishes = document.getElementById('btn-go-dishes')
    if (goDishes) goDishes.addEventListener('click', () => navigate('chef-dishes'))
    const goConfig = document.getElementById('btn-go-config')
    if (goConfig) goConfig.addEventListener('click', () => navigate('chef-config'))
    document.getElementById('btn-logout').addEventListener('click', async () => {
      await auth.signOut()
      state.session = null
      state.member = null
      state.uid = null
      state.snapshot = null
      navigate('login')
      route()
    })
  }

  /* ================= 视图：主厨后台 ================= */
  async function renderChef(opts) {
    const silent = opts && opts.silent
    if (!silent) {
      showLoadingIfCold('chef')
      updateTabBadge()
    }
    const ok = await loadSnapshot()
    if (!ok) return
    await signSnapshotImages()

    const finalized = !!(state.snapshot.config && state.snapshot.config.finalized_at)
    const groups = vm.buildGroups(state.snapshot, state.urlMap, state.uid, false)

    if (finalized) markOrdersRead()
    updateTabBadge()
    startPoll()

    let body = ''
    let totalDishes = 0
    let checkedCount = 0
    for (const g of groups) {
      body += '<div class="section-title">' + esc(g.categoryName) + '</div>'
      for (const d of g.dishes) {
        totalDishes++
        const checked = !!state.chefChecked[d.id]
        if (checked) checkedCount++
        const orderers = d.orderCount > 0
          ? '<div class="pick-orderers">' + d.orderCount + ' 人点 · ' + esc(d.orderersText) + '</div>'
          : '<div class="pick-orderers">还没人点</div>'
        body +=
          '<div class="pick-row' + (checked ? ' checked' : '') + '" data-dish="' + d.id + '">' +
          '<span class="pick-checkbox">✓</span>' +
          '<div class="pick-info"><div class="pick-name">' + esc(d.name) + '</div>' + orderers + '</div>' +
          '</div>'
      }
    }

    if (totalDishes === 0) {
      body = '<div class="state">' +
        '<span class="state-title">还没有菜品</span>' +
        '主厨需要先添加菜品，家人才能点菜。' +
        '<div class="mine-actions"><button class="btn-primary" id="btn-empty-go-dishes">去「菜品管理」添加</button></div>' +
        '</div>'
    }

    const bar = finalized
      ? '<div class="chef-bar">' +
        '<div class="chef-bar-info">已定稿 · 勾选后可「保存修改」覆盖，或重新开放点单</div>' +
        '<div class="modal-actions">' +
        '<button class="btn-ghost" id="btn-reopen">重新开放点单</button>' +
        '<button class="btn-primary" id="btn-save-final">保存修改</button>' +
        '</div></div>'
      : '<div class="chef-bar">' +
        '<div class="chef-bar-info">已选 ' + checkedCount + ' 道 · 点「确认定稿」后家人会看到结果</div>' +
        '<button class="btn-primary" id="btn-finalize"' + (checkedCount === 0 ? ' disabled' : '') + '>确认定稿</button>' +
        '</div>'

    setHTML(
      '<div class="page">' +
      '<div class="page-title">点单汇总</div>' +
      '<div class="page-sub">勾选要做的菜，由你决定，系统不推荐</div>' +
      body + bar +
      '</div>' +
      tabbarHTML('chef')
    )
    updateTabBadge()

    document.querySelectorAll('.pick-row').forEach((row) => {
      row.addEventListener('click', () => {
        const id = parseInt(row.getAttribute('data-dish'), 10)
        state.chefChecked[id] = !state.chefChecked[id]
        row.classList.toggle('checked')
        renderChefBar()
      })
    })

    const emptyGoDishes = document.getElementById('btn-empty-go-dishes')
    if (emptyGoDishes) emptyGoDishes.addEventListener('click', () => navigate('chef-dishes'))

    const finalizeBtn = document.getElementById('btn-finalize')
    if (finalizeBtn) {
      finalizeBtn.addEventListener('click', () => finalizeMenu(false))
    }
    const saveBtn = document.getElementById('btn-save-final')
    if (saveBtn) {
      saveBtn.addEventListener('click', () => finalizeMenu(true))
    }
    const reopenBtn = document.getElementById('btn-reopen')
    if (reopenBtn) {
      reopenBtn.addEventListener('click', async () => {
        const res = await data.reopenFinalMenu()
        if (res.error) {
          toast(res.error.message || '操作失败')
          return
        }
        state.chefChecked = {}
        markDirty()
        toast('已重新开放点单')
        renderChef()
      })
    }

    // 静默轮询重渲染后恢复勾选视觉
    if (silent) {
      for (const id in state.chefChecked) {
        if (!state.chefChecked[id]) continue
        const row = document.querySelector('.pick-row[data-dish="' + id + '"]')
        if (row) row.classList.add('checked')
      }
    }
  }

  function renderChefBar() {
    // 轮询会整页重渲染，这里只更新底部栏数字与按钮态（简单起见重渲染整个页）
    const count = Object.keys(state.chefChecked).filter((k) => state.chefChecked[k]).length
    const info = document.querySelector('.chef-bar-info')
    if (info) {
      const finalized = state.snapshot && state.snapshot.config && state.snapshot.config.finalized_at
      info.textContent = finalized
        ? '已定稿 · 勾选后可「保存修改」覆盖，或重新开放点单'
        : '已选 ' + count + ' 道 · 点「确认定稿」后家人会看到结果'
    }
    const btn = document.getElementById('btn-finalize')
    if (btn) btn.disabled = count === 0
  }

  /** 收集勾选 id 并定稿。ids 顺序：按分类 sort_order + 菜品 sort_order 固定遍历顺序。 */
  async function finalizeMenu(isUpdate) {
    const groups = vm.buildGroups(state.snapshot, state.urlMap, state.uid, false)
    const ids = []
    for (const g of groups) {
      for (const d of g.dishes) {
        if (state.chefChecked[d.id]) ids.push(d.id)
      }
    }
    if (ids.length === 0) {
      toast('请先勾选要做的菜')
      return
    }
    const res = await data.setFinalMenu(ids)
    if (res.error) {
      toast(res.error.message || '定稿失败，请重试')
      return
    }
    markDirty()
    toast(isUpdate ? '已保存修改' : '已定稿，家人现在能看到结果了')
    renderChef()
  }

  /* ================= 视图：菜品管理 ================= */
  async function renderChefDishes() {
    showLoadingIfCold('mine')
    const ok = await loadSnapshot()
    if (!ok) return
    await signSnapshotImages()

    const groups = vm.buildGroups(state.snapshot, state.urlMap, state.uid, false)
    let body = ''
    for (const g of groups) {
      body += '<div class="section-title">' + esc(g.categoryName) + '</div>'
      for (const d of g.dishes) {
        const thumb = d.imgUrl
          ? '<img class="dishmgr-thumb" src="' + esc(d.imgUrl) + '" data-path="' + esc(d.imagePath) + '" alt="">'
          : '<div class="dishmgr-initial">' + esc(d.initial) + '</div>'
        body +=
          '<div class="dishmgr-row">' + thumb +
          '<div class="dishmgr-info">' +
          '<div class="dishmgr-name">' + esc(d.name) + '</div>' +
          '<div class="dishmgr-meta">' + (d.isAvailable ? '' : '已下架 · ') + (d.description || '无简介') + '</div>' +
          '</div>' +
          '<div class="dishmgr-actions">' +
          '<button class="btn-text" data-edit="' + d.id + '">编辑</button>' +
          '<button class="btn-danger" data-del="' + d.id + '" data-name="' + esc(d.name) + '">删除</button>' +
          '</div></div>'
      }
    }
    if (!body) body = '<div class="state"><span class="state-title">还没有菜品</span>点下方按钮添加</div>'

    setHTML(
      '<div class="page">' +
      '<div class="page-title">菜品管理</div>' +
      '<div class="page-sub"><button class="btn-text" id="btn-go-config">菜单信息设置</button></div>' +
      body +
      '<div class="form-actions"><button class="btn-primary" id="btn-add-dish">+ 添加菜品</button></div>' +
      '<div class="mine-actions"><button class="btn-text" id="btn-back-mine">返回「我的」</button></div>' +
      '</div>' +
      tabbarHTML('mine')
    )

    document.getElementById('btn-add-dish').addEventListener('click', () => navigate('chef-dish-edit'))
    document.getElementById('btn-go-config').addEventListener('click', () => navigate('chef-config'))
    document.getElementById('btn-back-mine').addEventListener('click', () => navigate('mine'))
    document.querySelectorAll('[data-edit]').forEach((btn) => {
      btn.addEventListener('click', () => navigate('chef-dish-edit?id=' + btn.getAttribute('data-edit')))
    })
    document.querySelectorAll('[data-del]').forEach((btn) => {
      btn.addEventListener('click', () => confirmDeleteDish(parseInt(btn.getAttribute('data-del'), 10), btn.getAttribute('data-name')))
    })
  }

  function confirmDeleteDish(id, name) {
    showModal(
      '<div class="modal-title">删除「' + esc(name) + '」？</div>' +
      '<div style="font-size:13px;color:#8A7A6E;">相关点单和菜单记录会一并删除。</div>' +
      '<div class="modal-actions">' +
      '<button class="btn-ghost" id="modal-cancel">取消</button>' +
      '<button class="btn-primary" id="modal-ok">删除</button>' +
      '</div>'
    )
    document.getElementById('modal-cancel').addEventListener('click', closeModal)
    document.getElementById('modal-ok').addEventListener('click', async () => {
      const res = await data.deleteDish(id)
      if (res.error) {
        toast(res.error.message || '删除失败')
        return
      }
      closeModal()
      markDirty()
      toast('已删除')
      renderChefDishes()
    })
  }

  /* ================= 视图：菜品编辑（新增/修改） ================= */
  async function renderDishEdit(params) {
    await loadSnapshot()
    const dishId = params && params.id ? parseInt(params.id, 10) : null
    const dish = dishId
      ? state.snapshot.dishes.find((d) => d.id === dishId)
      : null

    if (dishId && !dish) {
      toast('菜品不存在')
      navigate('chef-dishes')
      return
    }

    // 若编辑已有带图菜品，先签出当前图
    let currentImgUrl = ''
    if (dish && dish.image_path) {
      const res = await storage.signImages([dish.image_path], 3600)
      currentImgUrl = (res.data || {})[dish.image_path] || ''
    }

    const catOptions = state.snapshot.categories
      .map((c) =>
        '<option value="' + c.id + '"' + (dish && dish.category_id === c.id ? ' selected' : '') + '>' +
        esc(c.name) + '</option>'
      )
      .join('')

    setHTML(
      '<div class="page">' +
      '<div class="page-title">' + (dish ? '编辑菜品' : '添加菜品') + '</div>' +
      '<div class="page-sub"></div>' +
      '<label class="form-label">菜名</label>' +
      '<input id="dish-name" class="form-input" maxlength="20" value="' + (dish ? esc(dish.name) : '') + '" placeholder="例如：红烧肉">' +
      '<label class="form-label">分类</label>' +
      '<select id="dish-cat" class="form-select">' + catOptions + '</select>' +
      '<label class="form-label">简介（可选）</label>' +
      '<textarea id="dish-desc" class="form-textarea" maxlength="60" placeholder="一句话介绍这道菜">' + (dish ? esc(dish.description) : '') + '</textarea>' +
      '<label class="form-label">图片</label>' +
      '<div class="upload-box" id="upload-box">' +
      (currentImgUrl ? '<img src="' + esc(currentImgUrl) + '" alt="">' : '') +
      '<span>' + (currentImgUrl ? '点我更换图片' : '点我上传图片') + '</span>' +
      '</div>' +
      '<input type="file" id="file-input" accept="image/*" class="hidden">' +
      '<div class="crop-row" id="crop-row" style="display:none;">' +
      '<button class="btn-ghost" id="btn-crop">裁剪图片</button>' +
      '</div>' +
      (dish
        ? '<label class="form-label" style="margin-top:18px;">状态</label>' +
          '<select id="dish-available" class="form-select">' +
          '<option value="1"' + (dish.is_available ? ' selected' : '') + '>在售（家人可点）</option>' +
          '<option value="0"' + (!dish.is_available ? ' selected' : '') + '>下架（不在菜单显示）</option>' +
          '</select>'
        : '') +
      '<div class="form-actions">' +
      '<button class="btn-primary" id="btn-save-dish">保存</button>' +
      '</div>' +
      '<div class="mine-actions"><button class="btn-text" id="btn-back-dishes">返回菜品管理</button></div>' +
      '</div>' +
      tabbarHTML('mine')
    )

    let pendingFile = null
    let pendingPreviewUrl = null
    const box = document.getElementById('upload-box')
    const fileInput = document.getElementById('file-input')
    const cropRow = document.getElementById('crop-row')

    function refreshPreview() {
      if (pendingPreviewUrl) URL.revokeObjectURL(pendingPreviewUrl)
      pendingPreviewUrl = pendingFile ? URL.createObjectURL(pendingFile) : null
      box.innerHTML =
        (pendingPreviewUrl ? '<img src="' + esc(pendingPreviewUrl) + '" alt="">' : '') +
        '<span>点我更换图片</span>'
      cropRow.style.display = pendingFile ? '' : 'none'
    }

    box.addEventListener('click', () => fileInput.click())
    fileInput.addEventListener('change', () => {
      const f = fileInput.files && fileInput.files[0]
      if (!f) return
      pendingFile = f
      refreshPreview()
    })

    // 裁剪：用当前待传图打开裁剪器，确认后用裁剪结果替换待传文件
    document.getElementById('btn-crop').addEventListener('click', async () => {
      if (!pendingFile) return
      const src = URL.createObjectURL(pendingFile)
      let cropped = null
      try {
        cropped = await NYCropper.open(src)
      } catch (e) {
        toast(e && e.message ? e.message : '图片加载失败')
      } finally {
        URL.revokeObjectURL(src)
      }
      if (cropped) {
        pendingFile = cropped
        refreshPreview()
        toast('已按裁剪尺寸生效，点保存上传')
      }
    })

    document.getElementById('btn-back-dishes').addEventListener('click', () => navigate('chef-dishes'))
    document.getElementById('btn-save-dish').addEventListener('click', async () => {
      const name = document.getElementById('dish-name').value.trim()
      const catId = parseInt(document.getElementById('dish-cat').value, 10)
      const desc = document.getElementById('dish-desc').value.trim()
      if (!name) {
        toast('请填菜名')
        return
      }

      const btn = document.getElementById('btn-save-dish')
      btn.disabled = true
      btn.textContent = pendingFile ? '上传图片中…' : '保存中…'

      // 先传图（如果有），失败即中止，不留孤儿文件
      let imagePath = dish ? dish.image_path : null
      if (pendingFile) {
        let up
        try {
          up = await storage.uploadDishImage(state.uid, pendingFile)
        } catch (e) {
          up = { data: null, error: { message: (e && e.message) || '上传失败，请检查网络后重试' } }
        }
        if (up.error) {
          btn.disabled = false
          btn.textContent = '保存'
          toast(up.error.message)
          return
        }
        imagePath = up.data
      }

      const row = {
        category_id: catId,
        name: name,
        description: desc,
        image_path: imagePath,
      }
      if (dish) {
        const sel = document.getElementById('dish-available')
        if (sel) row.is_available = sel.value === '1'
      }

      let res
      try {
        res = dish ? await data.updateDish(dish.id, row) : await data.createDish(row)
      } catch (e) {
        res = { data: null, error: { message: (e && e.message) || '保存失败，请重试' } }
      }
      if (res.error) {
        // 新建失败时回滚刚传的图
        if (!dish && imagePath) await storage.removeFile(imagePath)
        btn.disabled = false
        btn.textContent = '保存'
        toast(res.error.message || '保存失败，请重试')
        return
      }
      markDirty()
      toast('已保存')
      navigate('chef-dishes')
      route()
    })
  }

  /* ================= 视图：菜单信息设置 ================= */
  async function renderChefConfig() {
    await loadSnapshot()
    const cfg = state.snapshot.config || {}

    setHTML(
      '<div class="page">' +
      '<div class="page-title">菜单信息</div>' +
      '<div class="page-sub">这些信息会出现在最终的年夜饭菜单卡片上</div>' +
      '<label class="form-label">标题</label>' +
      '<input id="cfg-title" class="form-input" maxlength="10" value="' + esc(cfg.title || '') + '">' +
      '<label class="form-label">副标题</label>' +
      '<input id="cfg-subtitle" class="form-input" maxlength="20" value="' + esc(cfg.subtitle || '') + '">' +
      '<label class="form-label">农历日期</label>' +
      '<input id="cfg-lunar" class="form-input" maxlength="12" value="' + esc(cfg.lunar_date || '') + '" placeholder="丙午年除夕">' +
      '<label class="form-label">公历日期</label>' +
      '<input id="cfg-solar" class="form-input" type="date" value="' + esc((cfg.solar_date || '').split('T')[0]) + '">' +
      '<label class="form-label">祝福语</label>' +
      '<textarea id="cfg-blessing" class="form-textarea" maxlength="60">' + esc(cfg.blessing || '') + '</textarea>' +
      '<label class="form-label">落款署名</label>' +
      '<input id="cfg-signature" class="form-input" maxlength="20" value="' + esc(cfg.signature || '') + '" placeholder="全家敬上">' +
      '<label class="form-label">地点</label>' +
      '<input id="cfg-location" class="form-input" maxlength="20" value="' + esc(cfg.location || '') + '">' +
      '<div class="form-actions"><button class="btn-primary" id="btn-save-config">保存</button></div>' +
      '<div class="mine-actions"><button class="btn-text" id="btn-back-dishes2">返回菜品管理</button></div>' +
      '</div>' +
      tabbarHTML('mine')
    )

    document.getElementById('btn-back-dishes2').addEventListener('click', () => navigate('chef-dishes'))
    document.getElementById('btn-save-config').addEventListener('click', async () => {
      const title = document.getElementById('cfg-title').value.trim()
      if (!title) {
        toast('标题不能为空')
        return
      }
      const solar = document.getElementById('cfg-solar').value
      const res = await data.updateMenuConfig({
        title: title,
        subtitle: document.getElementById('cfg-subtitle').value.trim(),
        lunar_date: document.getElementById('cfg-lunar').value.trim(),
        solar_date: solar || null,
        blessing: document.getElementById('cfg-blessing').value.trim(),
        signature: document.getElementById('cfg-signature').value.trim(),
        location: document.getElementById('cfg-location').value.trim(),
      })
      if (res.error) {
        toast(res.error.message || '保存失败')
        return
      }
      markDirty()
      toast('已保存')
    })
  }

  /* ================= 视图：年夜饭 ================= */
  async function renderFinal() {
    showLoadingIfCold('final')
    const ok = await loadSnapshot()
    if (!ok) return
    await signSnapshotImages()

    const cfg = state.snapshot.config || {}
    const finalized = !!cfg.finalized_at
    const fin = vm.buildFinal(state.snapshot)

    let body = ''
    if (!finalized) {
      body =
        '<div class="state"><span class="state-title">菜单还没定稿</span>等主厨确认后，这里会显示最终的年夜饭菜单。</div>'
    } else if (fin.total === 0) {
      body = '<div class="state"><span class="state-title">定稿菜单是空的</span></div>'
    } else {
      let cats = ''
      for (const g of fin.groups) {
        cats +=
          '<div class="final-cat">' + esc(g.categoryName) + '</div>' +
          '<div class="final-cat-line"></div>'
        for (const d of g.dishes) {
          cats +=
            '<div class="final-dish">' +
            '<div class="final-dish-name">' + esc(d.name) + '</div>' +
            (d.description ? '<div class="final-dish-desc">' + esc(d.description) + '</div>' : '') +
            '</div>'
        }
      }
      const isChef = state.member && state.member.is_chef
      const blessLine = (cfg.blessing || '')
        ? '<div class="final-blessing-wrap">' +
          '<div class="final-blessing">' + esc(cfg.blessing) + '</div>' +
          (isChef
            ? '<button class="blessing-edit" id="btn-edit-blessing" title="修改祝福语">✎ 修改</button>'
            : '') +
          '</div>'
        : (isChef
            ? '<div class="final-blessing-wrap"><div class="final-blessing final-blessing-empty">还没有祝福语</div>' +
              '<button class="blessing-edit" id="btn-edit-blessing" title="添加祝福语">✎ 添加</button></div>'
            : '')
      body =
        '<div class="final-menu">' +
        '<div class="page-title" style="margin-top:0;">' + esc(cfg.title || '年夜饭') + '</div>' +
        '<div class="page-sub">' +
        [cfg.lunar_date, (cfg.solar_date || '').split('T')[0]].filter(Boolean).join(' · ') +
        '</div>' +
        cats +
        blessLine +
        '</div>' +
        '<div class="form-actions"><button class="btn-primary" id="btn-go-poster">生成菜单长图</button></div>'
    }

    setHTML(
      '<div class="page">' +
      '<div class="page-title">年夜饭菜单</div>' +
      '<div class="page-sub">' + (finalized ? '共 ' + fin.total + ' 道菜' : '') + '</div>' +
      body +
      '</div>' +
      tabbarHTML('final')
    )

    const posterBtn = document.getElementById('btn-go-poster')
    if (posterBtn) posterBtn.addEventListener('click', () => navigate('poster'))

    const blessBtn = document.getElementById('btn-edit-blessing')
    if (blessBtn) blessBtn.addEventListener('click', () => {
      showModal(
        '<div class="modal-title">修改祝福语</div>' +
        '<div class="form-row">' +
        '<textarea id="modal-blessing" class="form-textarea" maxlength="60" placeholder="愿这一桌热腾腾的饭菜，暖了你我他">' + esc(cfg.blessing || '') + '</textarea>' +
        '</div>' +
        '<div class="modal-actions">' +
        '<button id="modal-blessing-cancel" class="btn-ghost">取消</button>' +
        '<button id="modal-blessing-ok" class="btn-primary">保存</button>' +
        '</div>'
      )
      document.getElementById('modal-blessing-cancel').addEventListener('click', closeModal)
      document.getElementById('modal-blessing-ok').addEventListener('click', async () => {
        const val = document.getElementById('modal-blessing').value.trim()
        const btn = document.getElementById('modal-blessing-ok')
        btn.disabled = true
        const res = await data.updateMenuConfig({ blessing: val })
        btn.disabled = false
        if (res.error) {
          toast(res.error.message || '保存失败，请重试')
          return
        }
        markDirty()
        closeModal()
        toast('祝福语已更新')
        await renderFinal()
      })
    })
  }

  /* ================= 视图：长图 ================= */
  async function renderPoster() {
    setHTML('<div class="page"><div class="state"><span class="state-title">正在绘制菜单卡片…</span></div></div>' + tabbarHTML('final'))
    const ok = await loadSnapshot()
    if (!ok) return

    const cfg = state.snapshot.config || {}
    const fin = vm.buildFinal(state.snapshot)
    if (!cfg.finalized_at || fin.total === 0) {
      toast('还没有定稿菜单')
      navigate('final')
      return
    }

    // 等字体就绪再绘制，避免衬线字体未加载导致度量错误
    try {
      await document.fonts.ready
    } catch (e) { /* 忽略 */ }

    const canvas = document.createElement('canvas')
    const model = {
      title: cfg.title,
      subtitle: cfg.subtitle,
      lunarDate: cfg.lunar_date,
      solarDate: cfg.solar_date,
      blessing: cfg.blessing,
      signature: cfg.signature,
      location: cfg.location,
      groups: fin.groups.map((g) => ({ categoryName: g.categoryName, dishes: g.dishes })),
    }
    poster.render(canvas, model)
    const dataURL = poster.toDataURL(canvas)

    setHTML(
      '<div class="page">' +
      '<div class="page-title">菜单卡片</div>' +
      '<div class="page-sub">长按下方图片保存到相册，发到家庭群</div>' +
      '<div class="poster-wrap">' +
      '<img class="poster-img" src="' + dataURL + '" alt="年夜饭菜单">' +
      '<div class="poster-tip"><strong>长按图片</strong>即可保存到手机相册</div>' +
      '<button class="btn-ghost" id="btn-download">下载图片</button>' +
      '<div class="poster-fallback">如果长按保存失败（安卓微信较常见）：点微信右上角「···」→「在浏览器打开」，再长按图片保存。</div>' +
      '<div class="mine-actions"><button class="btn-text" id="btn-back-final">返回年夜饭菜单</button></div>' +
      '</div>' +
      '</div>' +
      tabbarHTML('final')
    )

    document.getElementById('btn-back-final').addEventListener('click', () => navigate('final'))
    document.getElementById('btn-download').addEventListener('click', () => {
      const a = document.createElement('a')
      a.href = dataURL
      a.download = '年夜饭菜单.png'
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
    })
  }

  /* ================= 启动 ================= */
  async function boot() {
    // ① 回调分发器：无条件先跑，早于登录闸门（code 一次性）
    const cb = await auth.handleCallback()
    if (cb.error) {
      // 兑换失败：不建会话，落到登录页并带错误信息
      state.session = null
      navigate('login')
      await route()
      // 把错误写到登录页
      const errEl = document.querySelector('.login-card .error-text')
      if (errEl) errEl.textContent = cb.error.message
      else {
        const card = document.querySelector('.login-card')
        if (card) {
          const span = document.createElement('span')
          span.className = 'error-text'
          span.textContent = cb.error.message
          card.appendChild(span)
        }
      }
      return
    }

    // ② 恢复会话
    const restored = await auth.restoreSession()
    state.session = restored.session
    state.uid = restored.uid
    state.member = restored.member

    // ③ 路由（闸门在 route 里）
    if (!state.session) {
      navigate('login')
    } else if (!state.member && parseHash().path !== 'login') {
      // 已登录但没填称呼：先填
      navigate('menu') // 先走正常路由，视图加载后弹称呼框
      await route()
      showNameModal()
      return
    }
    await route()
  }

  // hashchange + 页面重新可见时刷新
  window.addEventListener('hashchange', route)
  document.addEventListener('visibilitychange', async () => {
    if (!document.hidden && state.session) {
      const ok = await loadSnapshot({ force: true })
      if (ok) {
        await signSnapshotImages()
        updateTabBadge()
      }
    }
  })

  // 本地调试钩子（仅开发用，生产无害）：可注入假会话/假快照验证各页渲染
  window.__NY_DEBUG__ = {
    state: state,
    setSession(session, member, uid) {
      state.session = session
      state.member = member
      state.uid = uid
    },
    setSnapshot(s) {
      state.snapshot = s
    },
    setUrlMap(m) {
      state.urlMap = m
    },
    route: route,
    views: {
      login: renderLogin,
      menu: renderMenu,
      mine: renderMine,
      chef: renderChef,
      chefDishes: renderChefDishes,
      dishEdit: renderDishEdit,
      chefConfig: renderChefConfig,
      final: renderFinal,
    },
  }

  boot()
})()
