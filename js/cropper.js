/* cropper.js — 轻量图片裁剪器（无第三方依赖，Pointer Events 同时支持鼠标/触屏）
 * 用法：const file = await window.NYCropper.open(objectUrl)
 * 返回裁剪后的 JPEG File；用户取消返回 null。 */
(function () {
  const MIN_SIZE = 40 // 裁剪框最小边长（显示像素）

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image()
      img.onload = () => resolve(img)
      img.onerror = () => reject(new Error('图片加载失败'))
      img.src = src
    })
  }

  /** 计算裁剪结果：按裁剪框在原图上的区域 1:1 导出，最长边封顶 2000px（不放大原图） */
  function exportCrop(img, rect, displayScale) {
    const sx = rect.x / displayScale
    const sy = rect.y / displayScale
    let sw = rect.w / displayScale
    let sh = rect.h / displayScale
    sw = Math.min(sw, img.naturalWidth - sx)
    sh = Math.min(sh, img.naturalHeight - sy)
    const maxDim = 2000
    const scale = Math.min(1, maxDim / Math.max(sw, sh))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(sw * scale))
    canvas.height = Math.max(1, Math.round(sh * scale))
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height)
    return new Promise((resolve, reject) => {
      canvas.toBlob(
        (blob) => {
          if (!blob) return reject(new Error('裁剪导出失败'))
          resolve(new File([blob], 'dish-cropped.jpg', { type: 'image/jpeg' }))
        },
        'image/jpeg',
        0.85
      )
    })
  }

  async function open(src) {
    const img = await loadImage(src)
    return new Promise((resolve) => {
      /* ---------- 弹层结构 ---------- */
      const mask = document.createElement('div')
      mask.className = 'cropper-mask'
      const card = document.createElement('div')
      card.className = 'cropper-card'

      const title = document.createElement('div')
      title.className = 'cropper-title'
      title.textContent = '拖动调整位置，拉动四角调整大小'

      const stage = document.createElement('div')
      stage.className = 'cropper-stage'

      const canvas = document.createElement('canvas')
      canvas.className = 'cropper-canvas'
      const ctx = canvas.getContext('2d')
      stage.appendChild(canvas)

      /* 裁剪框 + 四角手柄 */
      const rect = document.createElement('div')
      rect.className = 'cropper-rect'
      const handles = []
      for (let i = 0; i < 4; i++) {
        const h = document.createElement('div')
        h.className = 'cropper-handle'
        rect.appendChild(h)
        handles.push(h)
      }
      stage.appendChild(rect)

      const actions = document.createElement('div')
      actions.className = 'cropper-actions'
      const btnCancel = document.createElement('button')
      btnCancel.className = 'btn-ghost'
      btnCancel.textContent = '取消'
      const btnOk = document.createElement('button')
      btnOk.className = 'btn-primary'
      btnOk.textContent = '确定裁剪'
      actions.appendChild(btnCancel)
      actions.appendChild(btnOk)

      card.appendChild(title)
      card.appendChild(stage)
      card.appendChild(actions)
      mask.appendChild(card)
      document.body.appendChild(mask)

      /* ---------- 布局：图片适配屏幕，裁剪框初始为图中最大正方形 ---------- */
      const vw = Math.min(window.innerWidth - 48, 420)
      const vh = Math.min(window.innerHeight - 260, 520)
      const scale = Math.min(vw / img.naturalWidth, vh / img.naturalHeight, 1)
      const dw = Math.round(img.naturalWidth * scale)
      const dh = Math.round(img.naturalHeight * scale)
      canvas.width = dw
      canvas.height = dh
      stage.style.width = dw + 'px'
      stage.style.height = dh + 'px'

      function draw() {
        ctx.clearRect(0, 0, dw, dh)
        ctx.drawImage(img, 0, 0, dw, dh)
      }

      // 裁剪框状态（显示像素坐标）
      const crop = { x: 0, y: 0, w: 0, h: 0 }
      function initCrop() {
        const side = Math.min(dw, dh)
        crop.w = side
        crop.h = side
        crop.x = Math.round((dw - side) / 2)
        crop.y = Math.round((dh - side) / 2)
      }

      function clamp() {
        crop.w = Math.max(MIN_SIZE, Math.min(crop.w, dw))
        crop.h = Math.max(MIN_SIZE, Math.min(crop.h, dh))
        crop.x = Math.max(0, Math.min(crop.x, dw - crop.w))
        crop.y = Math.max(0, Math.min(crop.y, dh - crop.h))
      }

      function renderRect() {
        clamp()
        rect.style.left = crop.x + 'px'
        rect.style.top = crop.y + 'px'
        rect.style.width = crop.w + 'px'
        rect.style.height = crop.h + 'px'
        // 手柄定位：nw, ne, se, sw
        const pos = [
          ['-8px', '-8px'],
          [crop.w - 8 + 'px', '-8px'],
          [crop.w - 8 + 'px', crop.h - 8 + 'px'],
          ['-8px', crop.h - 8 + 'px'],
        ]
        for (let i = 0; i < 4; i++) {
          handles[i].style.left = pos[i][0]
          handles[i].style.top = pos[i][1]
        }
      }

      initCrop()
      draw()
      renderRect()

      /* ---------- 交互：拖框移动 / 拉角缩放 ---------- */
      function stagePos(e) {
        const r = stage.getBoundingClientRect()
        return { px: e.clientX - r.left, py: e.clientY - r.top }
      }

      let gesture = null // { mode:'move'|'resize', corner:0-3, startX, startY, orig:{x,y,w,h} }

      function onDown(e, mode, corner) {
        e.preventDefault()
        e.stopPropagation()
        const p = stagePos(e)
        gesture = { mode: mode, corner: corner, startX: p.px, startY: p.py, orig: { x: crop.x, y: crop.y, w: crop.w, h: crop.h } }
        try {
          const el = e.target.setPointerCapture ? e.target : stage
          el.setPointerCapture(e.pointerId)
        } catch (err) { /* 某些环境不支持指针捕获，忽略 */ }
      }

      function onMove(e) {
        if (!gesture) return
        const p = stagePos(e)
        const dx = p.px - gesture.startX
        const dy = p.py - gesture.startY
        if (gesture.mode === 'move') {
          crop.x = gesture.orig.x + dx
          crop.y = gesture.orig.y + dy
        } else {
          // corner: 0=nw 1=ne 2=se 3=sw，自由调整（不锁定比例）
          const o = gesture.orig
          let x1 = o.x, y1 = o.y, x2 = o.x + o.w, y2 = o.y + o.h
          if (gesture.corner === 0) { x1 = o.x + dx; y1 = o.y + dy }
          else if (gesture.corner === 1) { x2 = o.x + o.w + dx; y1 = o.y + dy }
          else if (gesture.corner === 2) { x2 = o.x + o.w + dx; y2 = o.y + o.h + dy }
          else { x1 = o.x + dx; y2 = o.y + o.h + dy }
          crop.x = Math.min(x1, x2)
          crop.y = Math.min(y1, y2)
          crop.w = Math.abs(x2 - x1)
          crop.h = Math.abs(y2 - y1)
        }
        renderRect()
      }

      function onUp() {
        gesture = null
      }

      rect.addEventListener('pointerdown', (e) => {
        if (e.target.classList.contains('cropper-handle')) return
        onDown(e, 'move', 0)
      })
      for (let i = 0; i < 4; i++) {
        handles[i].addEventListener('pointerdown', (e) => onDown(e, 'resize', i))
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onUp)

      function cleanup(result) {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onUp)
        mask.remove()
        resolve(result)
      }

      btnCancel.addEventListener('click', () => cleanup(null))
      btnOk.addEventListener('click', async () => {
        btnOk.disabled = true
        btnOk.textContent = '处理中…'
        try {
          const file = await exportCrop(img, crop, scale)
          cleanup(file)
        } catch (err) {
          btnOk.disabled = false
          btnOk.textContent = '确定裁剪'
        }
      })
    })
  }

  window.NYCropper = { open }
})()
