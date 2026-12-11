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
    const [configRes, catRes, dishRes, orderRes, memberRes, finalRes, recipeRes, ingRes, listRes, itemRes] = await Promise.all([
      cloud.database.from('menu_config').select('*').eq('id', 1).maybeSingle(),
      cloud.database.from('categories').select('*').order('sort_order', { ascending: true }),
      cloud.database.from('dishes').select('*').order('sort_order', { ascending: true }),
      cloud.database.from('orders').select('*').order('created_at', { ascending: true }),
      cloud.database.from('members').select('owner_id, display_name, is_chef'),
      cloud.database.from('final_menu_entries').select('*').order('sort_order', { ascending: true }),
      cloud.database.from('recipes').select('*'),
      cloud.database.from('recipe_ingredients').select('*').order('sort_order', { ascending: true }),
      cloud.database.from('shopping_lists').select('*').order('created_at', { ascending: false }),
      cloud.database.from('shopping_items').select('*').order('sort_order', { ascending: true }),
    ])

    const firstError =
      configRes.error || catRes.error || dishRes.error || orderRes.error || memberRes.error || finalRes.error ||
      recipeRes.error || ingRes.error || listRes.error || itemRes.error
    if (firstError) return fail(firstError)

    return {
      data: {
        config: configRes.data || null,
        categories: catRes.data || [],
        dishes: dishRes.data || [],
        orders: orderRes.data || [],
        members: memberRes.data || [],
        finalEntries: finalRes.data || [],
        recipes: recipeRes.data || [],
        ingredients: ingRes.data || [],
        shoppingLists: listRes.data || [],
        shoppingItems: itemRes.data || [],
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

  /* ================= 做法（食谱）与食材 ================= */

  /** 保存一道菜的做法（含步骤 + 基准份量）。upsert：按 dish_id 冲突更新。 */
  async function saveRecipe(dishId, row) {
    // 先查是否已有 recipe
    const { data: existing } = await cloud.database.from('recipes').select('id').eq('dish_id', dishId).maybeSingle()
    const now = new Date().toISOString()
    if (existing && existing.id) {
      const { data, error } = await cloud.database
        .from('recipes')
        .update(Object.assign({}, row, { updated_at: now }))
        .eq('id', existing.id)
        .select()
      if (error) return fail(error)
      return { data: (data || [])[0] || null, error: null }
    }
    const { data, error } = await cloud.database
      .from('recipes')
      .insert(Object.assign({ dish_id: dishId }, row, { updated_at: now }))
      .select()
    if (error) return fail(error)
    return { data: (data || [])[0] || null, error: null }
  }

  /** 替换一道菜的全部食材（先删后插，前端提交完整列表）。 */
  async function replaceIngredients(recipeId, items) {
    const delRes = await cloud.database.from('recipe_ingredients').delete().eq('recipe_id', recipeId)
    if (delRes.error) return fail(delRes.error)

    if (!items || items.length === 0) return { data: [], error: null }

    const rows = items.map((it, i) => ({
      recipe_id: recipeId,
      category: it.category || '其他',
      name: it.name || '',
      amount: it.amount != null ? Number(it.amount) : 0,
      unit: it.unit || '克',
      note: it.note || '',
      sort_order: i,
    }))
    const { data, error } = await cloud.database.from('recipe_ingredients').insert(rows).select()
    if (error) return fail(error)
    return { data: data || [], error: null }
  }

  /** 用云服务大模型从做法步骤文本里抽取食材明细（带克数的自动归类）。 */
  async function extractIngredientsFromSteps(steps) {
    const prompt =
      '你是家常菜食材清单助手。请从下面的「做法步骤」文字里，找出所有出现并且标了用量（如 500克、2勺、3个、1把 等数字+单位）的食材和调料，输出为 JSON 数组。\n' +
      '规则：\n' +
      '1. 只提取步骤里明确写出来的食材/调料，不要凭空补充；没有写用量的不要提取。\n' +
      '2. category 只能是这六类之一：肉、菜、辛香料、调料、主食、其他。归类参考：猪牛羊鸡鱼虾蛋→肉；蔬菜菌菇→菜；葱姜蒜、洋葱、香菜、迷迭香、八角、桂皮、香叶、花椒、干辣椒、胡椒粒这类增香去腥的天然香料→辛香料；油盐酱醋糖料酒蚝油鸡精味精淀粉、胡椒粉、十三香这类瓶装或粉状调味品→调料；米面馒头年糕→主食；其余→其他。\n' +
      '3. amount 填数字（可含小数），unit 填原文单位（克/毫升/勺/个/根/把/块 等），name 填食材名。\n' +
      '4. 只返回纯 JSON 数组，不要任何解释、不要 markdown 代码块。没有符合条件的食材就返回 []。\n\n' +
      '做法步骤：\n' + steps

    try {
      const stream = cloud.llm.chat.completions.create({
        model: 'hy4flash-free',
        stream: true,
        temperature: 0.2,
        messages: [
          { role: 'system', content: '你只输出一个 JSON 数组，不要 markdown 代码块，不要多余文字。' },
          { role: 'user', content: prompt },
        ],
      })
      let text = ''
      for await (const chunk of stream) {
        const delta = chunk && chunk.choices && chunk.choices[0] && chunk.choices[0].delta
        if (delta && typeof delta.content === 'string') text += delta.content
      }
      const arr = parseIngredientsJSON(text)
      return { data: arr, error: null }
    } catch (e) {
      return fail({ message: (e && e.message) || 'AI 提取失败，请手动填写食材' })
    }
  }

  /** 容错解析模型返回的 JSON 数组（去掉代码块围栏、截取数组片段）。 */
  function parseIngredientsJSON(text) {
    if (!text) return []
    let s = String(text).trim()
    s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
    const start = s.indexOf('[')
    const end = s.lastIndexOf(']')
    if (start < 0 || end <= start) return []
    s = s.slice(start, end + 1)
    let arr
    try {
      arr = JSON.parse(s)
    } catch (e) {
      return []
    }
    if (!Array.isArray(arr)) return []
    const allowed = ['肉', '菜', '辛香料', '调料', '主食', '其他']
    return arr
      .map((it) => ({
        category: allowed.indexOf(it.category) >= 0 ? it.category : '其他',
        name: String(it.name || '').trim().slice(0, 12),
        amount: it.amount == null || isNaN(parseFloat(it.amount)) ? 0 : parseFloat(it.amount),
        unit: String(it.unit || '克').trim().slice(0, 4) || '克',
        note: '',
      }))
      .filter((it) => it.name)
  }

  /** 获取某菜的完整做法（步骤 + 食材列表），返回 {recipe, ingredients}。 */
  async function getRecipeByDish(dishId) {
    const { data: recipe } = await cloud.database.from('recipes').select('*').eq('dish_id', dishId).maybeSingle()
    if (!recipe) return { data: null, error: null }
    const { data: items } = await cloud.database
      .from('recipe_ingredients')
      .select('*')
      .eq('recipe_id', recipe.id)
      .order('sort_order', { ascending: true })
    return { data: { recipe: recipe, ingredients: items || [] }, error: null }
  }

  /* ================= 采购清单 ================= */

  /** 从定稿菜单一键生成采购清单（DB 端聚合 + 人数缩放），返回新 list id。 */
  async function generateShoppingList(servings) {
    const { data, error } = await cloud.database.rpc('generate_shopping_list', { p_servings: servings })
    if (error) return fail(error)
    return { data: data, error: null }
  }

  /** 更新清单基本信息（状态/人数）。 */
  async function updateShoppingList(id, row) {
    const { data, error } = await cloud.database
      .from('shopping_lists')
      .update(Object.assign({}, row, { updated_at: new Date().toISOString() }))
      .eq('id', id)
      .select()
    if (error) return fail(error)
    return { data: (data || [])[0] || null, error: null }
  }

  /** 更新单个采购项（数量/勾选/分类等）。 */
  async function updateShoppingItem(id, row) {
    const { data, error } = await cloud.database.from('shopping_items').update(row).eq('id', id).select()
    if (error) return fail(error)
    return { data: (data || [])[0] || null, error: null }
  }

  /** 删除单个采购项。 */
  async function deleteShoppingItem(id) {
    const { data, error } = await cloud.database.from('shopping_items').delete().eq('id', id).select()
    if (error) return fail(error)
    return { data: data || [], error: null }
  }

  /** 新增单个采购项。 */
  async function addShoppingItem(listId, row) {
    const { data, error } = await cloud.database
      .from('shopping_items')
      .insert(Object.assign({ list_id: listId }, row))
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
    saveRecipe,
    replaceIngredients,
    getRecipeByDish,
    extractIngredientsFromSteps,
    generateShoppingList,
    updateShoppingList,
    updateShoppingItem,
    deleteShoppingItem,
    addShoppingItem,
  }
})()
