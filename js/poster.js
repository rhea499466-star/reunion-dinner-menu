/* poster.js — 年夜饭菜单卡片渲染器（纯文字 · 中式请帖风格）。
 * 画布宽固定 1080 物理像素，高度按内容计算；两遍绘制：先量高度，再定尺寸，最后绘制。
 * 移植自小程序 utils/poster-renderer.js，绘制前需 await document.fonts.ready。
 */
(function () {
  const W = 1080
  const M = 96
  const CONTENT_W = W - M * 2
  const PAD_TOP = 96
  const PAD_BOTTOM = 96
  const MAX_H = 3900

  const C = {
    bg: '#FBF6EC',
    red: '#B3271F',
    gold: '#C8A45C',
    ink: '#3A2A22',
    muted: '#8A7A6E',
  }

  const SERIF = '"Songti SC","STSong","Noto Serif CJK SC","Source Han Serif SC","SimSun",serif'
  const SANS = '"PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans CJK SC",sans-serif'

  const CN_NUM = ['壹', '贰', '叁', '肆', '伍', '陆', '柒', '捌', '玖', '拾']

  function font(size, family, weight) {
    return (weight || 400) + ' ' + size + 'px ' + family
  }

  /** 把文字拆成不可断单元：ASCII 连续片段算一个，其余逐字 */
  function tokenize(text) {
    const out = []
    let buf = ''
    for (let i = 0; i < text.length; i++) {
      const ch = text.charAt(i)
      if (ch.charCodeAt(0) < 128) {
        buf += ch
      } else {
        if (buf) {
          out.push(buf)
          buf = ''
        }
        out.push(ch)
      }
    }
    if (buf) out.push(buf)
    return out
  }

  function measureSpaced(ctx, text, spacing) {
    if (!text) return 0
    let w = 0
    for (let i = 0; i < text.length; i++) {
      w += ctx.measureText(text.charAt(i)).width
    }
    return w + spacing * (text.length - 1)
  }

  /**
   * 折行。返回 { lines, truncated }
   * 超出 maxLines 时截断并加省略号（预留省略号宽度）。
   */
  function wrapText(ctx, text, maxWidth, spacing, maxLines) {
    const result = { lines: [], truncated: false }
    if (!text || maxLines <= 0) return result

    const tokens = tokenize(text)
    const lines = []
    let current = ''
    let overflow = false

    for (let i = 0; i < tokens.length; i++) {
      const candidate = current + tokens[i]
      if (current !== '' && measureSpaced(ctx, candidate, spacing) > maxWidth) {
        lines.push(current)
        if (lines.length >= maxLines) {
          overflow = true
          break
        }
        current = tokens[i]
      } else {
        current = candidate
      }
    }

    if (overflow) {
      result.truncated = true
    } else if (current) {
      lines.push(current)
    }

    if (result.truncated) {
      let last = lines[lines.length - 1] || ''
      const ell = '…'
      while (last.length > 0 && measureSpaced(ctx, last + ell, spacing) > maxWidth) {
        last = last.slice(0, last.length - 1)
      }
      lines[lines.length - 1] = last + ell
    }

    result.lines = lines
    return result
  }

  function drawSpaced(ctx, text, x, y, spacing, align) {
    if (!text) return
    const total = measureSpaced(ctx, text, spacing)
    let cx = x
    if (align === 'center') cx = x - total / 2
    else if (align === 'right') cx = x - total

    ctx.textBaseline = 'top'
    for (let i = 0; i < text.length; i++) {
      const ch = text.charAt(i)
      ctx.fillText(ch, cx, y)
      cx += ctx.measureText(ch).width + spacing
    }
  }

  function diamond(ctx, cx, cy, r) {
    ctx.beginPath()
    ctx.moveTo(cx, cy - r)
    ctx.lineTo(cx + r, cy)
    ctx.lineTo(cx, cy + r)
    ctx.lineTo(cx - r, cy)
    ctx.closePath()
    ctx.fill()
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath()
    ctx.moveTo(x + r, y)
    ctx.lineTo(x + w - r, y)
    ctx.arcTo(x + w, y, x + w, y + r, r)
    ctx.lineTo(x + w, y + h - r)
    ctx.arcTo(x + w, y + h, x + w - r, y + h, r)
    ctx.lineTo(x + r, y + h)
    ctx.arcTo(x, y + h, x, y + h - r, r)
    ctx.lineTo(x, y + r)
    ctx.arcTo(x, y, x + r, y, r)
    ctx.closePath()
  }

  function formatSolarDate(iso) {
    if (!iso) return ''
    const parts = String(iso).split('T')[0].split('-')
    if (parts.length !== 3) return ''
    return parts[0] + '.' + parts[1] + '.' + parts[2]
  }

  /**
   * 计算版式。descLines: 2 / 1 / 0
   * 返回 { ops, height }
   */
  function computeLayout(ctx, model, descLines) {
    const ops = []
    let y = PAD_TOP

    // 抬头区
    if (model.lunarDate) {
      ctx.font = font(28, SANS, 400)
      ops.push({ type: 'text', text: model.lunarDate, x: W / 2, y: y, size: 28, spacing: 6, color: C.muted, family: SANS, weight: 400, align: 'center' })
      y += 28 * 1.3 + 28
    }

    const title = model.title || '年夜饭'
    ctx.font = font(96, SERIF, 600)
    ops.push({ type: 'text', text: title, x: W / 2, y: y, size: 96, spacing: 24, color: C.red, family: SERIF, weight: 600, align: 'center' })
    y += 96 * 1.2 + 24

    ops.push({ type: 'deco', y: y + 10 })
    y += 20 + 24

    if (model.subtitle) {
      ctx.font = font(36, SANS, 500)
      ops.push({ type: 'text', text: model.subtitle, x: W / 2, y: y, size: 36, spacing: 8, color: C.ink, family: SANS, weight: 500, align: 'center' })
      y += 36 * 1.3 + 48
    } else {
      y += 48
    }

    ops.push({ type: 'seal', y: y })
    y += 120 + 40

    // 分类分栏
    const groups = model.groups || []
    for (let g = 0; g < groups.length; g++) {
      const group = groups[g]
      const label = (CN_NUM[g] || String(g + 1)) + ' · ' + group.categoryName
      ctx.font = font(44, SERIF, 600)
      const labelW = measureSpaced(ctx, label, 6)

      y += 40
      ops.push({ type: 'catTitle', text: label, y: y, width: labelW })
      y += 44 * 1.3 + 28

      const dishes = group.dishes || []
      for (let d = 0; d < dishes.length; d++) {
        const dish = dishes[d]

        ctx.font = font(52, SERIF, 500)
        const nameWrap = wrapText(ctx, dish.name, CONTENT_W, 2, 1)
        ops.push({ type: 'text', text: nameWrap.lines[0] || '', x: W / 2, y: y, size: 52, spacing: 2, color: C.ink, family: SERIF, weight: 500, align: 'center' })
        y += 52 * 1.3

        if (descLines > 0 && dish.description) {
          y += 12
          ctx.font = font(28, SANS, 400)
          const descWrap = wrapText(ctx, dish.description, CONTENT_W, 1, descLines)
          for (let l = 0; l < descWrap.lines.length; l++) {
            ops.push({ type: 'text', text: descWrap.lines[l], x: W / 2, y: y, size: 28, spacing: 1, color: C.muted, family: SANS, weight: 400, align: 'center' })
            y += 28 * 1.5
          }
        }

        y += 16 + 16
      }
    }

    // 落款区
    y += 64
    ops.push({ type: 'tripleDiamond', y: y + 8 })
    y += 16 + 40

    if (model.blessing) {
      ctx.font = font(40, SERIF, 500)
      const bWrap = wrapText(ctx, model.blessing, CONTENT_W, 4, 3)
      for (let l = 0; l < bWrap.lines.length; l++) {
        ops.push({ type: 'text', text: bWrap.lines[l], x: W / 2, y: y, size: 40, spacing: 4, color: C.red, family: SERIF, weight: 500, align: 'center' })
        y += 40 * 1.5
      }
    }

    if (model.signature) {
      y += 32
      ctx.font = font(32, SANS, 400)
      ops.push({ type: 'text', text: '—— ' + model.signature, x: W - M, y: y, size: 32, spacing: 2, color: C.ink, family: SANS, weight: 400, align: 'right' })
      y += 32 * 1.4
    }

    const dateText = formatSolarDate(model.solarDate)
    const footLine = [dateText, model.location].filter(Boolean).join(' · ')
    if (footLine) {
      y += 12
      ctx.font = font(26, SANS, 400)
      ops.push({ type: 'text', text: footLine, x: W - M, y: y, size: 26, spacing: 2, color: C.muted, family: SANS, weight: 400, align: 'right' })
      y += 26 * 1.4
    }

    y += PAD_BOTTOM

    return { ops: ops, height: Math.ceil(y) }
  }

  function drawFrame(ctx, height) {
    ctx.fillStyle = C.bg
    ctx.fillRect(0, 0, W, height)

    ctx.strokeStyle = C.gold
    ctx.lineWidth = 3
    ctx.strokeRect(48, 48, W - 96, height - 96)

    ctx.strokeStyle = C.red
    ctx.lineWidth = 1
    ctx.strokeRect(60, 60, W - 120, height - 120)

    // 四角回纹
    const corners = [
      [60, 60, 1, 1],
      [W - 60, 60, -1, 1],
      [60, height - 60, 1, -1],
      [W - 60, height - 60, -1, -1],
    ]
    ctx.strokeStyle = C.gold
    ctx.lineWidth = 2
    for (let i = 0; i < corners.length; i++) {
      const cx = corners[i][0]
      const cy = corners[i][1]
      const sx = corners[i][2]
      const sy = corners[i][3]
      ctx.beginPath()
      ctx.moveTo(cx + sx * 44, cy + sy * 12)
      ctx.lineTo(cx + sx * 12, cy + sy * 12)
      ctx.lineTo(cx + sx * 12, cy + sy * 44)
      ctx.lineTo(cx + sx * 28, cy + sy * 44)
      ctx.lineTo(cx + sx * 28, cy + sy * 28)
      ctx.stroke()
    }
  }

  function drawOps(ctx, ops) {
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i]

      if (op.type === 'text') {
        ctx.font = font(op.size, op.family, op.weight)
        ctx.fillStyle = op.color
        drawSpaced(ctx, op.text, op.x, op.y, op.spacing, op.align)
        continue
      }

      if (op.type === 'deco') {
        ctx.strokeStyle = C.gold
        ctx.lineWidth = 2
        const cx = W / 2
        ctx.beginPath()
        ctx.moveTo(cx - 8 - 120, op.y)
        ctx.lineTo(cx - 8, op.y)
        ctx.moveTo(cx + 8, op.y)
        ctx.lineTo(cx + 8 + 120, op.y)
        ctx.stroke()
        ctx.fillStyle = C.gold
        diamond(ctx, cx, op.y, 8)
        continue
      }

      if (op.type === 'seal') {
        const size = 120
        const cx = W / 2
        const cy = op.y + size / 2
        ctx.save()
        ctx.translate(cx, cy)
        ctx.rotate((-6 * Math.PI) / 180)
        ctx.globalAlpha = 0.92
        ctx.fillStyle = C.red
        roundRect(ctx, -size / 2, -size / 2, size, size, 12)
        ctx.fill()
        ctx.globalAlpha = 1
        ctx.fillStyle = C.bg
        ctx.font = font(44, SERIF, 600)
        ctx.textBaseline = 'top'
        ctx.fillText('团', -44, -48)
        ctx.fillText('圆', 4, -48)
        ctx.fillText('美', -44, 4)
        ctx.fillText('满', 4, 4)
        ctx.restore()
        continue
      }

      if (op.type === 'catTitle') {
        const cx = W / 2
        ctx.font = font(44, SERIF, 600)
        ctx.fillStyle = C.red
        drawSpaced(ctx, op.text, cx, op.y, 6, 'center')

        ctx.strokeStyle = C.gold
        ctx.lineWidth = 2
        const lineY = op.y + 44 * 0.65
        ctx.beginPath()
        ctx.moveTo(M, lineY)
        ctx.lineTo(cx - op.width / 2 - 24, lineY)
        ctx.moveTo(cx + op.width / 2 + 24, lineY)
        ctx.lineTo(W - M, lineY)
        ctx.stroke()
        continue
      }

      if (op.type === 'tripleDiamond') {
        ctx.fillStyle = C.gold
        const cx = W / 2
        diamond(ctx, cx - 28, op.y, 6)
        diamond(ctx, cx, op.y, 8)
        diamond(ctx, cx + 28, op.y, 6)
        continue
      }
    }
  }

  /**
   * 渲染整张卡片。
   * canvas: HTMLCanvasElement（canvas.width 会被设为 1080，canvas.height 设为实际高度）
   * 返回 { height, descLines }
   */
  function render(canvas, model) {
    const ctx = canvas.getContext('2d')

    canvas.width = W
    canvas.height = 10

    let layout = computeLayout(ctx, model, 2)
    let descLines = 2
    if (layout.height > MAX_H) {
      layout = computeLayout(ctx, model, 1)
      descLines = 1
    }
    if (layout.height > MAX_H) {
      layout = computeLayout(ctx, model, 0)
      descLines = 0
    }

    canvas.height = layout.height
    drawFrame(ctx, layout.height)
    drawOps(ctx, layout.ops)

    return { height: layout.height, descLines: descLines }
  }

  /** 导出 dataURL（png）。 */
  function toDataURL(canvas) {
    return canvas.toDataURL('image/png')
  }

  window.NYPoster = { render, toDataURL, WIDTH: W, MAX_HEIGHT: MAX_H }
})()
