/* data.js — 数据层（移植自小程序 utils/data.js） */
(function () {
  const cloud = window.NYCloud

  function fail(error) {
    return { data: null, error: error || { message: '未知错误' } }
  }

  async function getSession() {
    const { data, error } = await cloud.auth.getSession()
    if (error || !data) return null
    return data
  }

  /** 拉取全部业务数据（数据量上限：10 人 × 12 菜，足够小） */
  async function loadSnapshot() {
    const [configRes, catRes, dishRes, orderRes, memberRes, finalRes] = await Promise.all([
      cloud.database.from('menu_config').select('*').eq('id', 1).maybeSingle(),
      cloud.database.from('categories').select('*').order('sort_order', { ascending: true }),
      cloud.database.from('dishes').select('*').order('sort_order', { ascending: true }),
      cloud.database.from('orders').select('*').order('created_at', { ascending: true }),
      cloud.database.from('members').select('owner_id, display_name, is_chef'),
      cloud.database.from('final_menu_entries').select('*').order('sort_order', { ascending: true }),
    ])

    const firstError =
      configRes.error || catRes.error || dishRes.error || orderRes.error || memberRes.error || finalRes.error
    if (firstError) return fail(firstError)

    return {
      data: {
        config: configRes.data || null,
        categories: catRes.data || [],
        dishes: dishRes.data || [],
        orders: orderRes.data || [],
        members: memberRes.data || [],
        finalEntries: finalRes.data || [],
      },
      error: null,
    }
  }

  async function getMember(uid) {
    const { data, error } = await cloud.database
      .from('members')
      .select('owner_id, display_name, is_chef')
      .eq('owner_id', uid)
      .maybeSingle()
    if (error) return fail(error)
    return { data: data || null, error: null }
  }

  async function upsertProfile(displayName) {
    const { data, error } = await cloud.database.rpc('upsert_my_profile', { p_display_name: displayName })
    if (error) return fail(error)
    return { data, error: null }
  }

  async function claimChef() {
    const { data, error } = await cloud.database.rpc('claim_chef')
    if (error) return fail(error)
    return { data: data === true, error: null }
  }

  /** 点一道菜（幂等：依赖 orders_owner_dish_uniq 唯一索引，重复点捕获 23505 视为成功） */
  async function addOrder(dishId) {
    const { data, error } = await cloud.database
      .from('orders')
      .insert({ dish_id: dishId })
      .select()
    if (error) {
      if (error.code === '23505') return { data: [], error: null }
      if (error.code === '23503') return fail({ message: '请先到「我的」页面填写称呼' })
      if (error.code === '42501') return fail({ message: '菜单已定稿，无法再点菜' })
      return fail(error)
    }
    return { data: data || [], error: null }
  }

  async function removeOrder(dishId, ownerId) {
    const { data, error } = await cloud.database
      .from('orders')
      .delete()
      .eq('dish_id', dishId)
      .eq('owner_id', ownerId)
      .select()
    if (error) return fail(error)
    return { data: data || [], error: null }
  }

  async function setFinalMenu(dishIds) {
    const { data, error } = await cloud.database.rpc('set_final_menu', { p_dish_ids: dishIds })
    if (error) return fail(error)
    return { data, error: null }
  }

  async function reopenFinalMenu() {
    const { data, error } = await cloud.database.rpc('reopen_final_menu')
    if (error) return fail(error)
    return { data, error: null }
  }

  async function createDish(row) {
    const { data, error } = await cloud.database.from('dishes').insert(row).select()
    if (error) return fail(error)
    return { data: (data || [])[0] || null, error: null }
  }

  async function updateDish(id, row) {
    const { data, error } = await cloud.database.from('dishes').update(row).eq('id', id).select()
    if (error) return fail(error)
    return { data: (data || [])[0] || null, error: null }
  }

  async function deleteDish(id) {
    const { data, error } = await cloud.database.from('dishes').delete().eq('id', id).select()
    if (error) return fail(error)
    return { data: data || [], error: null }
  }

  async function updateMenuConfig(row) {
    const { data, error } = await cloud.database
      .from('menu_config')
      .update(Object.assign({}, row, { updated_at: new Date().toISOString() }))
      .eq('id', 1)
      .select()
    if (error) return fail(error)
    return { data: (data || [])[0] || null, error: null }
  }

  window.NYData = {
    getSession,
    loadSnapshot,
    getMember,
    upsertProfile,
    claimChef,
    addOrder,
    removeOrder,
    setFinalMenu,
    reopenFinalMenu,
    createDish,
    updateDish,
    deleteDish,
    updateMenuConfig,
  }
})()
