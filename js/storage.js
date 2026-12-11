/* storage.js — 图片上传与签名 URL（网页版：File 直接作上传 body） */
(function () {
  const cloud = window.NYCloud

  /**
   * 批量签发图片 URL。签名 URL 是短期凭证：只放内存，不落库、不写缓存、不打日志。
   */
  async function signImages(paths, ttl) {
    const unique = []
    const seen = {}
    for (let i = 0; i < paths.length; i++) {
      const p = paths[i]
      if (p && !seen[p]) {
        seen[p] = true
        unique.push(p)
      }
    }
    if (unique.length === 0) return { data: {}, error: null }

    const { data, error } = await cloud.storage.createSignedUrls(unique, ttl || 3600)
    if (error) return { data: {}, error: error }

    const map = {}
    const rows = Array.isArray(data) ? data : []
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]
      if (!row) continue
      const key = row.path || row.key || unique[i]
      const url = row.signedUrl || row.url || row.signedURL
      if (key && url) map[key] = url
    }
    return { data: map, error: null }
  }

  /** 单张重签（<img onerror> 兜底用） */
  async function resignOne(path) {
    const { data, error } = await cloud.storage.createSignedUrl(path, 3600)
    if (error) return { data: null, error: error }
    const url = data && (data.signedUrl || data.url || data.signedURL)
    return { data: url || null, error: null }
  }

  /**
   * 上传菜品图到 shared/<chefUid>/dishes/。
   * 必须放 shared：users/ 只有本人可读，家人看不到。
   * body 直接用浏览器 File（Blob），无需 ArrayBuffer。
   */
  async function uploadDishImage(chefUid, file) {
    if (!file) return { data: null, error: { message: '没有选到图片' } }
    const name = 'dishes/' + Date.now() + '-' + Math.floor(Math.random() * 100000) + '.jpg'
    let path
    try {
      path = cloud.storage.sharedPath(chefUid, name)
    } catch (e) {
      return { data: null, error: { message: '生成存储路径失败' } }
    }

    const { error } = await cloud.storage.upload(path, file, {
      contentType: file.type || 'image/jpeg',
      upsert: false,
    })
    if (error) return { data: null, error: { message: error.message || '上传失败，请重试' } }

    return { data: path, error: null }
  }

  /** 删除上传但没能写入数据库的图片（回滚用） */
  async function removeFile(path) {
    if (!path) return { data: null, error: null }
    const { error } = await cloud.storage.remove([path])
    return { data: null, error: error || null }
  }

  window.NYStorage = { signImages, resignOne, uploadDishImage, removeFile }
})()
