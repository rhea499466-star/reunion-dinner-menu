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
    elderMode: false,
    speakingDishId: null,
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
    // 每次打开弹窗先复位做法弹窗的特殊布局，避免影响其他弹窗
    const card = document.querySelector('#modal-mask .modal-card')
    if (card) card.classList.remove('modal-card--recipe')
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
    'chef-recipe': renderRecipeEdit,
    'chef-config': renderChefConfig,
    shopping: renderShopping,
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
    if (path !== 'menu') stopDishSpeech()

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
  /**
   * 点菜后就地增删快照里的 order 记录。
   * 目的：不整体重渲染，页面滚动位置就不会被顶回顶部。
   */
  function applyOrderLocally(dishId, wasOrdered, rows) {
    if (!state.snapshot || !state.snapshot.orders) return
    const arr = state.snapshot.orders
    if (wasOrdered) {
      for (let i = arr.length - 1; i >= 0; i--) {
        if (arr[i].dish_id === dishId && arr[i].owner_id === state.uid) arr.splice(i, 1)
      }
      return
    }
    const exists = arr.some((o) => o.dish_id === dishId && o.owner_id === state.uid)
    if (exists) return
    // 幂等插入（23505）时服务端可能不回行，用最小字段兜底
    arr.push((rows && rows[0]) || { dish_id: dishId, owner_id: state.uid })
  }

  /** 只刷新被点那一张卡片的人数、点菜人、按钮态；其余 DOM 一律不动 */
  function refreshDishCard(btn, dishId) {
    const groups = vm.buildGroups(state.snapshot, state.urlMap, state.uid, true)
    let item = null
    for (let gi = 0; gi < groups.length && !item; gi++) {
      const list = groups[gi].dishes
      for (let di = 0; di < list.length; di++) {
        if (list[di].id === dishId) { item = list[di]; break }
      }
    }
    if (!item) return
    const card = btn.closest('.dish-card')
    if (!card) return
    const orderers = card.querySelector('.dish-orderers')
    if (orderers) {
      orderers.textContent = item.orderCount > 0
        ? item.orderCount + ' 人点' + (item.orderersText ? ' · ' + item.orderersText : '')
        : ''
    }
    btn.classList.toggle('ordered', item.orderedByMe)
    btn.textContent = item.orderedByMe ? '已点 ✓' : '我想吃这道'
  }

  function stopDishSpeech() {
    if ('speechSynthesis' in window) window.speechSynthesis.cancel()
    state.speakingDishId = null
    document.querySelectorAll('.dish-speak').forEach((el) => {
      el.classList.remove('speaking')
      el.setAttribute('aria-label', '朗读菜品')
    })
  }

  function speakDish(button) {
    if (!('speechSynthesis' in window) || !('SpeechSynthesisUtterance' in window)) {
      toast('当前浏览器暂不支持语音朗读')
      return
    }
    const dishId = button.getAttribute('data-dish-id')
    if (state.speakingDishId === dishId) {
      stopDishSpeech()
      return
    }
    stopDishSpeech()
    const category = button.getAttribute('data-category') || ''
    const name = button.getAttribute('data-name') || ''
    const description = button.getAttribute('data-description') || ''
    const text = [category, name, description].filter(Boolean).join('。')
    if (!text) return
    const utterance = new SpeechSynthesisUtterance(text)
    utterance.lang = 'zh-CN'
    utterance.rate = 0.9
    utterance.onend = () => {
      if (state.speakingDishId === dishId) stopDishSpeech()
    }
    utterance.onerror = () => {
      if (state.speakingDishId === dishId) {
        stopDishSpeech()
        toast('语音播放失败，请重试')
      }
    }
    state.speakingDishId = dishId
    button.classList.add('speaking')
    button.setAttribute('aria-label', '停止朗读')
    window.speechSynthesis.speak(utterance)
  }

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
            ? '<span class="dish-orderers">' + d.orderCount + ' 人点' + (d.orderersText ? ' · ' + esc(d.orderersText) : '') + '</span>'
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
            '<div class="dish-footer">' +
            '<button type="button" class="dish-speak" data-dish-id="' + esc(d.id) +
            '" data-category="' + esc(g.categoryName) + '" data-name="' + esc(d.name) +
            '" data-description="' + esc(d.description || '') + '" aria-label="朗读菜品" title="朗读菜品">🔊</button>' +
            orderers + btn + '</div>' +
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
      tabbarHTML('menu') +
      '<button type="button" class="elder-mode-toggle' + (state.elderMode ? ' active' : '') +
      '" aria-pressed="' + (state.elderMode ? 'true' : 'false') + '">长辈模式</button>'
    )
    updateTabBadge()

    const elderToggle = document.querySelector('.elder-mode-toggle')
    if (elderToggle) {
      document.getElementById('app').classList.toggle('elder-mode', state.elderMode)
      elderToggle.addEventListener('click', () => {
        state.elderMode = !state.elderMode
        document.getElementById('app').classList.toggle('elder-mode', state.elderMode)
        elderToggle.classList.toggle('active', state.elderMode)
        elderToggle.setAttribute('aria-pressed', state.elderMode ? 'true' : 'false')
        if (!state.elderMode) stopDishSpeech()
      })
    }

    document.querySelectorAll('.dish-speak').forEach((button) => {
      button.addEventListener('click', () => speakDish(button))
    })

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
          if (btn._busy) return
          const dishId = parseInt(btn.getAttribute('data-dish'), 10)
          const wasOrdered = btn.classList.contains('ordered')
          btn._busy = true
          btn.disabled = true
          const res = wasOrdered
            ? await data.removeOrder(dishId, state.uid)
            : await data.addOrder(dishId)
          btn._busy = false
          btn.disabled = false
          if (res.error) {
            toast(res.error.message || '操作失败，请重试')
            return
          }
          // 关键：只就地刷新这一张卡片，不调 renderMenu()，
          // 否则 #app 整段重建会让滚动位置跳回顶部。
          applyOrderLocally(dishId, wasOrdered, res.data)
          markDirty()
          refreshDishCard(btn, dishId)
          toast(wasOrdered ? '已取消' : '已点上，主厨会看到')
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
          '<button class="btn-text pick-recipe" data-recipe="' + d.id + '">查看做法</button>' +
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

    // 采购清单入口（仅定稿后显示）
    const shoppingEntry = finalized
      ? '<div class="chef-bar" style="margin-top:12px;">' +
        '<div class="chef-bar-info">菜单已定稿，可生成采购清单去采购</div>' +
        '<button class="btn-primary" id="btn-go-shopping">🧺 采购清单</button>' +
        '</div>'
      : ''

    setHTML(
      '<div class="page">' +
      '<div class="page-title">点单汇总</div>' +
      '<div class="page-sub">勾选要做的菜，由你决定，系统不推荐</div>' +
      body + bar + shoppingEntry +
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

    // 查看做法（阻止冒泡，避免触发勾选）
    document.querySelectorAll('.pick-recipe').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        showRecipeModal(parseInt(btn.getAttribute('data-recipe'), 10))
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

    const goShoppingBtn = document.getElementById('btn-go-shopping')
    if (goShoppingBtn) goShoppingBtn.addEventListener('click', () => navigate('shopping'))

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

  /** 弹窗展示某道菜的做法：只显示步骤文本，内容区固定高度、内部滚动，关闭按钮固定在底部 */
  function showRecipeModal(dishId) {
    const { recipeByDish } = vm.indexRecipes(state.snapshot)
    const r = recipeByDish[dishId]
    const dish = state.snapshot.dishes.find((d) => d.id === dishId)
    const name = dish ? dish.name : '这道菜'
    if (!r) {
      showModal(
        '<div class="modal-title">' + esc(name) + '的做法</div>' +
        '<div style="font-size:13px;color:#8A7A6E;padding:12px 0;">还没填写做法，去「菜品管理」里点这道菜的「做法」按钮补上吧。</div>' +
        '<div class="modal-actions"><button class="btn-primary" id="modal-recipe-close">知道了</button></div>'
      )
      document.getElementById('modal-recipe-close').addEventListener('click', closeModal)
      return
    }
    showModal(
      '<div class="modal-title">' + esc(name) + ' · 做法</div>' +
      '<div class="recipe-scroll">' + esc(r.steps || '（还没填写做法步骤）') + '</div>' +
      '<div class="modal-actions"><button class="btn-primary" id="modal-recipe-close">关闭</button></div>'
    )
    const card = document.querySelector('#modal-mask .modal-card')
    if (card) card.classList.add('modal-card--recipe')
    document.getElementById('modal-recipe-close').addEventListener('click', closeModal)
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
          '<button class="btn-text" data-recipe="' + d.id + '">做法</button>' +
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
    document.querySelectorAll('[data-recipe]').forEach((btn) => {
      btn.addEventListener('click', () => navigate('chef-recipe?id=' + btn.getAttribute('data-recipe')))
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
      (dish
        ? '<div class="recipe-hint">🍳 做法与食材请到菜品管理页，点这道菜的「做法」单独编辑 →</div>'
        : '') +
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

  /* ================= 视图：做法编辑（独立页，从菜品管理进入） ================= */
  async function renderRecipeEdit(params) {
    await loadSnapshot()
    const dishId = params && params.id ? parseInt(params.id, 10) : null
    const dish = dishId ? state.snapshot.dishes.find((d) => d.id === dishId) : null
    if (!dish) {
      toast('菜品不存在')
      navigate('chef-dishes')
      return
    }

    const { recipeByDish, ingByRecipe } = vm.indexRecipes(state.snapshot)
    const existingRecipe = recipeByDish[dish.id] || null
    const existingIngs = existingRecipe ? (ingByRecipe[existingRecipe.id] || []) : []

    setHTML(
      '<div class="page">' +
      '<div class="page-title">' + esc(dish.name) + ' · 做法</div>' +
      '<div class="page-sub">做法和食材用于自动生成采购清单</div>' +

      '<label class="form-label">做法步骤</label>' +
      '<textarea id="recipe-steps" class="form-textarea" maxlength="800" placeholder="例如：1. 五花肉500克切块焯水；2. 生抽2勺、老抽1勺、冰糖20克炒糖色；3. 下肉翻炒后加水没过，炖40分钟">' + (existingRecipe ? esc(existingRecipe.steps) : '') + '</textarea>' +
      '<div class="recipe-extract-bar">' +
      '<button class="btn-ghost" id="btn-extract-ing">✨ 从步骤自动提取食材</button>' +
      '<span class="recipe-extract-tip">把你标了克数的食材写进步骤，点这里自动汇总</span>' +
      '</div>' +

      '<label class="form-label">基准份量</label>' +
      '<div class="form-row form-inline">' +
      '<input id="recipe-servings" class="form-input" type="number" min="1" max="20" value="' + (existingRecipe && existingRecipe.servings ? existingRecipe.servings : 3) + '">' +
      '<span class="form-inline-label">人份（下面的克重按此份量填写）</span>' +
      '</div>' +

      '<label class="form-label">食材明细 <span class="recipe-ing-count" id="ing-count"></span></label>' +
      '<div id="recipe-ing-list" class="recipe-ing-list"></div>' +
      '<button class="btn-text" id="btn-add-ing">+ 手动添加食材</button>' +

      '<div class="form-actions">' +
      '<button class="btn-primary" id="btn-save-recipe">保存做法</button>' +
      '</div>' +
      '<div class="mine-actions"><button class="btn-text" id="btn-back-dishes2">返回菜品管理</button></div>' +
      '</div>' +
      tabbarHTML('mine')
    )

    const ING_CATS = ['肉', '菜', '辛香料', '调料', '主食', '其他']
    const ingState = existingIngs.map((it) => ({
      category: it.category || '其他',
      name: it.name || '',
      amount: it.amount != null ? String(it.amount) : '',
      unit: it.unit || '克',
    }))

    function ingRowHTML(it, idx) {
      const catOpts = ING_CATS.map((c) =>
        '<option value="' + c + '"' + (it.category === c ? ' selected' : '') + '>' + c + '</option>'
      ).join('')
      return (
        '<div class="ing-row" data-idx="' + idx + '">' +
        '<select class="ing-cat">' + catOpts + '</select>' +
        '<input class="ing-name" maxlength="12" placeholder="食材名" value="' + esc(it.name) + '">' +
        '<input class="ing-amount" type="number" min="0" step="0.5" placeholder="数量" value="' + esc(it.amount) + '">' +
        '<input class="ing-unit" maxlength="4" placeholder="单位" value="' + esc(it.unit) + '">' +
        '<button class="btn-danger ing-del" type="button">删</button>' +
        '</div>'
      )
    }

    function renderIngList() {
      const wrap = document.getElementById('recipe-ing-list')
      if (!wrap) return
      wrap.innerHTML = ingState.length ? ingState.map(ingRowHTML).join('')
        : '<div class="ing-empty">还没有食材，写好做法步骤后点「自动提取」，或手动添加</div>'
      document.getElementById('ing-count').textContent = ingState.length ? '（' + ingState.length + ' 项）' : ''
      wrap.querySelectorAll('.ing-row').forEach((row) => {
        const idx = parseInt(row.getAttribute('data-idx'), 10)
        row.querySelector('.ing-cat').addEventListener('change', (e) => { ingState[idx].category = e.target.value })
        row.querySelector('.ing-name').addEventListener('input', (e) => { ingState[idx].name = e.target.value })
        row.querySelector('.ing-amount').addEventListener('input', (e) => { ingState[idx].amount = e.target.value })
        row.querySelector('.ing-unit').addEventListener('input', (e) => { ingState[idx].unit = e.target.value })
        row.querySelector('.ing-del').addEventListener('click', () => {
          ingState.splice(idx, 1)
          renderIngList()
        })
      })
    }
    renderIngList()

    document.getElementById('btn-add-ing').addEventListener('click', () => {
      ingState.push({ category: '肉', name: '', amount: '', unit: '克' })
      renderIngList()
      const rows = document.querySelectorAll('#recipe-ing-list .ing-row')
      if (rows.length) rows[rows.length - 1].querySelector('.ing-name').focus()
    })

    // AI 从做法步骤抽取食材
    const extractBtn = document.getElementById('btn-extract-ing')
    extractBtn.addEventListener('click', async () => {
      const steps = document.getElementById('recipe-steps').value.trim()
      if (!steps) {
        toast('请先写做法步骤，并把食材克数标进去')
        return
      }
      const oldText = extractBtn.textContent
      extractBtn.disabled = true
      extractBtn.textContent = '正在识别食材…'
      const res = await data.extractIngredientsFromSteps(steps)
      extractBtn.disabled = false
      extractBtn.textContent = oldText
      if (res.error) {
        toast(res.error.message || '识别失败，请手动添加')
        return
      }
      const items = res.data || []
      if (!items.length) {
        toast('没从步骤里找到带用量的食材，请检查写法或手动添加')
        return
      }
      ingState.splice(0, ingState.length, ...items.map((it) => ({
        category: it.category || '其他',
        name: it.name || '',
        amount: it.amount != null ? String(it.amount) : '',
        unit: it.unit || '克',
      })))
      renderIngList()
      toast('已提取 ' + items.length + ' 项食材，可再微调')
    })

    document.getElementById('btn-back-dishes2').addEventListener('click', () => navigate('chef-dishes'))
    document.getElementById('btn-save-recipe').addEventListener('click', async () => {
      const steps = document.getElementById('recipe-steps').value.trim()
      const servings = parseInt(document.getElementById('recipe-servings').value, 10) || 3
      const ings = ingState
        .map((it) => ({
          category: it.category || '其他',
          name: (it.name || '').trim(),
          amount: it.amount === '' ? 0 : (parseFloat(it.amount) || 0),
          unit: (it.unit || '').trim() || '克',
          note: '',
        }))
        .filter((it) => it.name)

      const btn = document.getElementById('btn-save-recipe')
      btn.disabled = true
      btn.textContent = '保存中…'
      const rRes = await data.saveRecipe(dish.id, { steps: steps, servings: servings })
      if (rRes.error) {
        btn.disabled = false
        btn.textContent = '保存做法'
        toast(rRes.error.message || '保存失败')
        return
      }
      if (rRes.data && rRes.data.id) {
        const iRes = await data.replaceIngredients(rRes.data.id, ings)
        if (iRes.error) {
          btn.disabled = false
          btn.textContent = '保存做法'
          toast(iRes.error.message || '食材保存失败')
          return
        }
      }
      markDirty()
      toast('做法已保存')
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

  /* ================= 视图：采购清单 ================= */
  async function renderShopping(params) {
    showLoadingIfCold('shopping')
    const ok = await loadSnapshot()
    if (!ok) return

    const lists = state.snapshot.shoppingLists || []
    const itemsByList = vm.groupShoppingItems(state.snapshot)
    // 找当前"进行中"的清单：优先 active，其次 draft，其次最近一条
    let cur = lists.find((l) => l.status === 'active') ||
      lists.find((l) => l.status === 'draft') ||
      (lists.length ? lists[0] : null)

    // 若指定了 id（生成后跳转），则定位到该清单
    if (params && params.id) {
      const target = lists.find((l) => String(l.id) === String(params.id))
      if (target) cur = target
    }

    const finalized = !!(state.snapshot.config && state.snapshot.config.finalized_at)

    // 无进行中清单 → 显示生成入口
    if (!cur || (cur.status === 'done')) {
      const canGen = finalized
      setHTML(
        '<div class="page">' +
        '<div class="page-title">采购清单</div>' +
        '<div class="page-sub">按定稿菜单自动汇总食材，同类累加</div>' +
        (canGen
          ? '<div class="state">' +
            '<span class="state-title">还没有采购清单</span>' +
            '定稿菜单里每道菜都要先填好「做法」和「食材克重」，才能自动生成。' +
            '<div class="form-actions"><button class="btn-primary" id="btn-gen-list">一键生成采购清单</button></div>' +
            '</div>'
          : '<div class="state"><span class="state-title">菜单还没定稿</span>先回「后台」定稿菜单，再回来生成采购清单。</div>') +
        (lists.some((l) => l.status === 'done')
          ? '<div class="mine-actions"><button class="btn-text" id="btn-history">查看历史清单</button></div>'
          : '') +
        '</div>' +
        tabbarHTML('chef')
      )
      const genBtn = document.getElementById('btn-gen-list')
      if (genBtn) genBtn.addEventListener('click', () => askServings())
      const hisBtn = document.getElementById('btn-history')
      if (hisBtn) hisBtn.addEventListener('click', () => showHistory())
      return
    }

    const items = itemsByList[cur.id] || []
    const isDraft = cur.status === 'draft'
    const isActive = cur.status === 'active'
    let checkedCount = items.filter((it) => it.checked).length

    // 按分类分组
    const catOrder = ['肉', '菜', '辛香料', '调料', '主食', '其他']
    const grouped = {}
    for (const it of items) {
      const c = it.category || '其他'
      if (!grouped[c]) grouped[c] = []
      grouped[c].push(it)
    }

    let body = ''
    for (const c of catOrder) {
      if (!grouped[c] || grouped[c].length === 0) continue
      body += '<div class="section-title">' + esc(c) + '</div>'
      for (const it of grouped[c]) {
        const checkedCls = it.checked ? ' checked' : ''
        body +=
          '<div class="shop-item' + checkedCls + '" data-item="' + it.id + '">' +
          '<span class="shop-check">' + (it.checked ? '✓' : '') + '</span>' +
          '<div class="shop-info">' +
          '<div class="shop-name">' + esc(it.name) + '</div>' +
          (it.note ? '<div class="shop-note">' + esc(it.note) + '</div>' : '') +
          '</div>' +
          '<div class="shop-amt">' + (Number(it.amount) % 1 === 0 ? Number(it.amount) : it.amount) + ' ' + esc(it.unit) + '</div>' +
          (isDraft ? '<button class="btn-danger shop-del" data-del="' + it.id + '">删</button>' : '') +
          '</div>'
      }
    }
    if (!body) body = '<div class="state"><span class="state-title">清单是空的</span>没有食材需要采购</div>'

    const bottom = isDraft
      ? '<div class="chef-bar">' +
        '<div class="chef-bar-info">确认前可删除家里已有的食材</div>' +
        '<div class="modal-actions">' +
        '<button class="btn-ghost" id="btn-regenerate">重新生成</button>' +
        '<button class="btn-primary" id="btn-confirm-list">确认清单</button>' +
        '</div></div>'
      : isActive
        ? '<div class="chef-bar">' +
          '<div class="chef-bar-info">已购 ' + checkedCount + ' / ' + items.length + ' 项</div>' +
          '<button class="btn-primary" id="btn-done-shopping">采购完毕</button>' +
          '</div>'
        : ''

    setHTML(
      '<div class="page">' +
      '<div class="page-title">采购清单</div>' +
      '<div class="page-sub">' + (isDraft ? '按 ' + (cur.servings || 3) + ' 人份生成 · 可调整' : '按 ' + (cur.servings || 3) + ' 人份 · 逐项勾选') + '</div>' +
      body + bottom +
      '</div>' +
      tabbarHTML('chef')
    )

    // 勾选/取消勾选（采购态）
    document.querySelectorAll('.shop-item').forEach((el) => {
      el.addEventListener('click', async (e) => {
        if (e.target.closest('.shop-del')) return
        if (!isActive) return
        if (el._busy) return
        const id = parseInt(el.getAttribute('data-item'), 10)
        const it = items.find((x) => x.id === id)
        if (!it) return
        el._busy = true
        const res = await data.updateShoppingItem(id, { checked: !it.checked })
        el._busy = false
        if (res.error) { toast('操作失败'); return }
        // 就地更新这一行 + 底部计数，不整页重绘，滚动位置保持不变
        it.checked = !it.checked
        el.classList.toggle('checked', it.checked)
        const box = el.querySelector('.shop-check')
        if (box) box.textContent = it.checked ? '✓' : ''
        checkedCount = items.filter((x) => x.checked).length
        const info = document.querySelector('.chef-bar-info')
        if (info) info.textContent = '已购 ' + checkedCount + ' / ' + items.length + ' 项'
        markDirty()
      })
    })

    // 删除食材（编辑态）——结构会变，重绘但把滚动位置还原
    document.querySelectorAll('.shop-del').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation()
        if (btn._busy) return
        btn._busy = true
        const id = parseInt(btn.getAttribute('data-del'), 10)
        const y = window.scrollY || document.documentElement.scrollTop || 0
        const res = await data.deleteShoppingItem(id)
        if (res.error) { btn._busy = false; toast('删除失败'); return }
        markDirty()
        await renderShopping()
        window.scrollTo(0, y)
      })
    })

    const regenBtn = document.getElementById('btn-regenerate')
    if (regenBtn) regenBtn.addEventListener('click', () => askServings(true))

    const confirmBtn = document.getElementById('btn-confirm-list')
    if (confirmBtn) {
      confirmBtn.addEventListener('click', async () => {
        const res = await data.updateShoppingList(cur.id, { status: 'active' })
        if (res.error) { toast('确认失败'); return }
        markDirty()
        toast('清单已确认，开始采购吧')
        renderShopping()
      })
    }

    const doneBtn = document.getElementById('btn-done-shopping')
    if (doneBtn) {
      doneBtn.addEventListener('click', async () => {
        const res = await data.updateShoppingList(cur.id, { status: 'done' })
        if (res.error) { toast('操作失败'); return }
        markDirty()
        toast('本餐采购完成 🎉')
        navigate('chef-dishes')
        route()
      })
    }

    // 生成清单：询问人数 → 调 RPC
    async function askServings(force) {
      showModal(
        '<div class="modal-title">' + (force ? '重新生成采购清单' : '生成采购清单') + '</div>' +
        '<label class="form-label">实际吃饭人数</label>' +
        '<input id="gen-servings" class="form-input" type="number" min="1" max="30" value="' + (cur ? cur.servings : 3) + '" placeholder="例如 6">' +
        '<div style="font-size:12px;color:#8A7A6E;margin:8px 0;">食材克重 = 做法里的基准克重 × 人数 ÷ 基准份量，重复菜自动累加。</div>' +
        '<div class="modal-actions">' +
        '<button class="btn-ghost" id="modal-cancel">取消</button>' +
        '<button class="btn-primary" id="modal-gen-ok">生成</button>' +
        '</div>'
      )
      document.getElementById('modal-cancel').addEventListener('click', closeModal)
      document.getElementById('modal-gen-ok').addEventListener('click', async () => {
        const n = parseInt(document.getElementById('gen-servings').value, 10) || 0
        if (n < 1) { toast('请输入人数'); return }
        const btn = document.getElementById('modal-gen-ok')
        btn.disabled = true
        btn.textContent = '生成中…'
        const res = await data.generateShoppingList(n)
        if (res.error) {
          btn.disabled = false
          btn.textContent = '生成'
          toast(res.error.message || '生成失败（确认每道菜都填了食材）')
          return
        }
        closeModal()
        markDirty()
        toast('清单已生成')
        navigate('shopping?id=' + res.data)
        route()
      })
    }

    // 历史清单（简单列出 done 的清单）
    function showHistory() {
      const done = lists.filter((l) => l.status === 'done')
      if (!done.length) { toast('还没有历史清单'); return }
      const html = done.map((l) => {
        const its = itemsByList[l.id] || []
        const bought = its.filter((x) => x.checked).length
        return '<div class="history-row"><span>' + esc(l.servings) + ' 人份 · ' + bought + '/' + its.length + ' 项已购</span>' +
          '<span class="history-time">' + esc(String(l.updated_at || l.created_at || '').slice(0, 10)) + '</span></div>'
      }).join('')
      showModal(
        '<div class="modal-title">历史采购清单</div>' +
        '<div class="history-list">' + html + '</div>' +
        '<div class="modal-actions"><button class="btn-primary" id="modal-history-close">关闭</button></div>'
      )
      document.getElementById('modal-history-close').addEventListener('click', closeModal)
    }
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
