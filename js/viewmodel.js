/* viewmodel.js — 聚合逻辑（移植自小程序 utils/viewmodel.js） */
(function () {
  function indexBy(list, key) {
    const map = {}
    for (let i = 0; i < list.length; i++) map[list[i][key]] = list[i]
    return map
  }

  function bySortOrder(a, b) {
    if (a.sort_order !== b.sort_order) return a.sort_order - b.sort_order
    return a.id - b.id
  }

  /** 分类 + 菜品分组（按分类 sort_order → 菜品 sort_order 固定顺序） */
  function buildGroups(snapshot, urlMap, uid, onlyAvailable) {
    const nameByUid = {}
    for (let i = 0; i < snapshot.members.length; i++) {
      nameByUid[snapshot.members[i].owner_id] = snapshot.members[i].display_name
    }

    const ordersByDish = {}
    for (let i = 0; i < snapshot.orders.length; i++) {
      const o = snapshot.orders[i]
      if (!ordersByDish[o.dish_id]) ordersByDish[o.dish_id] = []
      ordersByDish[o.dish_id].push(o)
    }

    const finalSet = {}
    for (let i = 0; i < snapshot.finalEntries.length; i++) {
      finalSet[snapshot.finalEntries[i].dish_id] = true
    }

    const categories = snapshot.categories.slice().sort(bySortOrder)
    const groups = []

    for (let c = 0; c < categories.length; c++) {
      const cat = categories[c]
      const dishes = snapshot.dishes
        .filter((d) => d.category_id === cat.id)
        .filter((d) => (onlyAvailable ? d.is_available : true))
        .sort(bySortOrder)

      const items = []
      for (let i = 0; i < dishes.length; i++) {
        const d = dishes[i]
        const orders = ordersByDish[d.id] || []
        const names = []
        let orderedByMe = false
        for (let k = 0; k < orders.length; k++) {
          const name = nameByUid[orders[k].owner_id]
          if (name) names.push(name)
          if (uid && orders[k].owner_id === uid) orderedByMe = true
        }
        items.push({
          id: d.id,
          name: d.name,
          initial: d.name ? d.name.charAt(0) : '菜',
          description: d.description || '',
          imagePath: d.image_path || '',
          imgUrl: (d.image_path && urlMap && urlMap[d.image_path]) || '',
          isAvailable: d.is_available,
          orderCount: orders.length,
          orderersText: names.join('、'),
          orderedByMe: orderedByMe,
          inFinal: !!finalSet[d.id],
        })
      }

      if (items.length === 0) continue

      groups.push({
        categoryId: cat.id,
        categoryName: cat.name,
        dishes: items,
        dishCount: items.length,
      })
    }

    return groups
  }

  /** 我的提交：三态分组 */
  function buildMine(snapshot, uid) {
    const dishById = indexBy(snapshot.dishes, 'id')
    const catById = indexBy(snapshot.categories, 'id')
    const finalized = !!(snapshot.config && snapshot.config.finalized_at)
    const finalSet = {}
    for (let i = 0; i < snapshot.finalEntries.length; i++) {
      finalSet[snapshot.finalEntries[i].dish_id] = true
    }

    const doList = []
    const skipList = []
    const waitList = []

    const mine = snapshot.orders.filter((o) => o.owner_id === uid)
    for (let i = 0; i < mine.length; i++) {
      const dish = dishById[mine[i].dish_id]
      if (!dish) continue
      const cat = catById[dish.category_id]
      const item = {
        id: dish.id,
        name: dish.name,
        categoryName: cat ? cat.name : '',
      }
      if (!finalized) {
        waitList.push(item)
      } else if (finalSet[dish.id]) {
        doList.push(item)
      } else {
        skipList.push(item)
      }
    }

    return {
      finalized: finalized,
      doList: doList,
      skipList: skipList,
      waitList: waitList,
      confirmedCount: doList.length,
    }
  }

  /** 最终菜单：只含入选菜品，按分类分栏，分类内按主厨定稿顺序 */
  function buildFinal(snapshot) {
    const entryByDish = {}
    for (let i = 0; i < snapshot.finalEntries.length; i++) {
      entryByDish[snapshot.finalEntries[i].dish_id] = snapshot.finalEntries[i]
    }

    const categories = snapshot.categories.slice().sort(bySortOrder)
    const groups = []
    let total = 0

    for (let c = 0; c < categories.length; c++) {
      const cat = categories[c]
      const dishes = snapshot.dishes
        .filter((d) => d.category_id === cat.id && entryByDish[d.id])
        .sort((a, b) => entryByDish[a.id].sort_order - entryByDish[b.id].sort_order)

      if (dishes.length === 0) continue

      const items = []
      for (let i = 0; i < dishes.length; i++) {
        const d = dishes[i]
        items.push({ id: d.id, name: d.name, description: d.description || '' })
      }
      total += items.length
      groups.push({ categoryId: cat.id, categoryName: cat.name, dishes: items })
    }

    return { groups: groups, total: total }
  }

  /** 中文数字编号（壹贰叁…） */
  const CN_NUM = ['壹', '贰', '叁', '肆', '伍', '陆', '柒', '捌', '玖', '拾']
  function cnNumber(index) {
    return CN_NUM[index] || String(index + 1)
  }

  /** 把 recipes 与 ingredients 索引起来，方便按菜查询。
   *  返回 { recipeByDish, ingByRecipe } */
  function indexRecipes(snapshot) {
    const recipeByDish = {}
    const ingByRecipe = {}
    for (let i = 0; i < snapshot.recipes.length; i++) {
      const r = snapshot.recipes[i]
      recipeByDish[r.dish_id] = r
      ingByRecipe[r.id] = []
    }
    for (let j = 0; j < snapshot.ingredients.length; j++) {
      const it = snapshot.ingredients[j]
      if (ingByRecipe[it.recipe_id]) ingByRecipe[it.recipe_id].push(it)
    }
    return { recipeByDish: recipeByDish, ingByRecipe: ingByRecipe }
  }

  /** 把采购项按 list_id 分组，返回 { [listId]: [items] } */
  function groupShoppingItems(snapshot) {
    const byList = {}
    for (let i = 0; i < snapshot.shoppingItems.length; i++) {
      const it = snapshot.shoppingItems[i]
      if (!byList[it.list_id]) byList[it.list_id] = []
      byList[it.list_id].push(it)
    }
    return byList
  }

  window.NYView = { buildGroups, buildMine, buildFinal, cnNumber, indexBy, indexRecipes, groupShoppingItems }
})()
