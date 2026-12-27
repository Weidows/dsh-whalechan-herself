/**
 * 极简二维码编码器：只做字节模式、纠错等级 M、版本 1–10、固定掩码 0。
 *
 * 只为面板里把 bili-cli 的扫码登录链接画成 SVG 而写，不引第三方依赖。
 * 算法对齐 Nayuki QR Code generator 的分块/交织/放置规则；掩码不挑最优，
 * 解码器读格式信息里的掩码号即可，不影响可扫性。
 */
const ECL_M_FORMAT_BITS = 0

/** 版本 1–10（M 级）：[总码字, 每块纠错码字, 组1块数, 组1数据码字, 组2块数, 组2数据码字]。 */
const BLOCKS_M = [
  null,
  [26, 10, 1, 16, 0, 0],
  [44, 16, 1, 28, 0, 0],
  [70, 26, 1, 44, 0, 0],
  [100, 18, 2, 32, 0, 0],
  [134, 24, 2, 43, 0, 0],
  [172, 16, 4, 27, 0, 0],
  [196, 18, 4, 31, 0, 0],
  [242, 22, 2, 38, 2, 39],
  [292, 22, 3, 36, 2, 37],
  [346, 26, 4, 43, 1, 44],
]

const ALIGNMENT = [
  null,
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
]

const REMAINDER_BITS = [0, 0, 7, 7, 7, 7, 7, 0, 0, 0, 0]

function dataCodewords(version) {
  const [, , g1n, g1d, g2n, g2d] = BLOCKS_M[version]
  return g1n * g1d + g2n * g2d
}

/** 字节模式能装下的最大字节数（版本 1–9 长度字段 8 位，版本 10 起 16 位）。 */
export function byteCapacity(version) {
  const lenBits = version <= 9 ? 8 : 16
  return Math.floor((dataCodewords(version) * 8 - 4 - lenBits) / 8)
}

export function pickVersion(byteLength) {
  for (let v = 1; v <= 10; v += 1) {
    if (byteLength <= byteCapacity(v)) return v
  }
  throw new Error(`登录链接太长（${byteLength} 字节），超出二维码版本 10 的容量`)
}

// ---- GF(256) / Reed-Solomon ----
const EXP = new Uint8Array(512)
const LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i += 1) {
    EXP[i] = x
    LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i += 1) EXP[i] = EXP[i - 255]
}
function gfMul(a, b) {
  if (a === 0 || b === 0) return 0
  return EXP[LOG[a] + LOG[b]]
}

function rsGenerator(degree) {
  let poly = [1]
  for (let i = 0; i < degree; i += 1) {
    const next = new Array(poly.length + 1).fill(0)
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j]
      next[j + 1] ^= gfMul(poly[j], EXP[i])
    }
    poly = next
  }
  return poly
}

function rsRemainder(data, gen) {
  const result = new Array(gen.length - 1).fill(0)
  for (const b of data) {
    const factor = b ^ result.shift()
    result.push(0)
    for (let i = 0; i < result.length; i += 1) result[i] ^= gfMul(gen[i + 1], factor)
  }
  return result
}

function encodeData(bytes, version) {
  const capBits = dataCodewords(version) * 8
  const bits = []
  const push = (value, length) => {
    for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1)
  }
  push(0b0100, 4)
  push(bytes.length, version <= 9 ? 8 : 16)
  for (const b of bytes) push(b, 8)
  const terminator = Math.min(4, capBits - bits.length)
  for (let i = 0; i < terminator; i += 1) bits.push(0)
  while (bits.length % 8 !== 0) bits.push(0)
  const data = []
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0
    for (let j = 0; j < 8; j += 1) v = (v << 1) | bits[i + j]
    data.push(v)
  }
  for (let pad = 0xec; data.length < capBits / 8; pad ^= 0xec ^ 0x11) data.push(pad)
  return data
}

function interleave(data, version) {
  const [, ecLen, g1n, g1d, g2n, g2d] = BLOCKS_M[version]
  const blocks = []
  const ecBlocks = []
  const gen = rsGenerator(ecLen)
  let pos = 0
  for (let i = 0; i < g1n; i += 1) {
    const block = data.slice(pos, pos + g1d)
    pos += g1d
    blocks.push(block)
    ecBlocks.push(rsRemainder(block, gen))
  }
  for (let i = 0; i < g2n; i += 1) {
    const block = data.slice(pos, pos + g2d)
    pos += g2d
    blocks.push(block)
    ecBlocks.push(rsRemainder(block, gen))
  }
  const out = []
  const maxData = Math.max(g1n > 0 ? g1d : 0, g2n > 0 ? g2d : 0)
  for (let i = 0; i < maxData; i += 1) {
    for (const block of blocks) if (i < block.length) out.push(block[i])
  }
  for (let i = 0; i < ecLen; i += 1) {
    for (const ec of ecBlocks) out.push(ec[i])
  }
  return out
}

function alignmentPositions(version) {
  return ALIGNMENT[version]
}

/** 生成模块矩阵：返回 boolean[][]（true = 深色），不含静区。 */
export function qrMatrix(text) {
  const bytes = [...new TextEncoder().encode(String(text))]
  const version = pickVersion(bytes.length)
  const size = version * 4 + 17
  const modules = Array.from({ length: size }, () => new Array(size).fill(false))
  const isFunction = Array.from({ length: size }, () => new Array(size).fill(false))

  const setFunction = (x, y, dark) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return
    modules[y][x] = dark
    isFunction[y][x] = true
  }

  // 定位图形 + 分隔符
  const drawFinder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy))
        setFunction(cx + dx, cy + dy, dist !== 2 && dist !== 4)
      }
    }
  }
  drawFinder(3, 3)
  drawFinder(size - 4, 3)
  drawFinder(3, size - 4)

  // 时序图形
  for (let i = 0; i < size; i += 1) {
    if (!isFunction[6][i]) setFunction(i, 6, i % 2 === 0)
    if (!isFunction[i][6]) setFunction(6, i, i % 2 === 0)
  }

  // 校正图形（跳过与定位图形重叠的三处）
  const align = alignmentPositions(version)
  for (const ay of align) {
    for (const ax of align) {
      if ((ax === 6 && ay === 6) || (ax === 6 && ay === size - 7) || (ax === size - 7 && ay === 6)) continue
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          setFunction(ax + dx, ay + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
        }
      }
    }
  }

  // 预留格式信息区域（先画掩码 0 的占位，最后覆盖真值）
  const drawFormat = (mask) => {
    const data = (ECL_M_FORMAT_BITS << 3) | mask
    let rem = data
    for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
    const bits = ((data << 10) | rem) ^ 0x5412
    const bit = (i) => ((bits >>> i) & 1) !== 0
    for (let i = 0; i <= 5; i += 1) setFunction(8, i, bit(i))
    setFunction(8, 7, bit(6))
    setFunction(8, 8, bit(7))
    setFunction(7, 8, bit(8))
    for (let i = 9; i < 15; i += 1) setFunction(14 - i, 8, bit(i))
    for (let i = 0; i < 8; i += 1) setFunction(size - 1 - i, 8, bit(i))
    for (let i = 8; i < 15; i += 1) setFunction(8, size - 15 + i, bit(i))
    setFunction(8, size - 8, true) // 固定深色模块
  }
  drawFormat(0)

  // 版本信息（版本 7 起）
  if (version >= 7) {
    let rem = version
    for (let i = 0; i < 12; i += 1) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25)
    const bits = (version << 12) | rem
    for (let i = 0; i < 18; i += 1) {
      const dark = ((bits >>> i) & 1) !== 0
      const a = size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      setFunction(a, b, dark)
      setFunction(b, a, dark)
    }
  }

  // 数据码字
  const codewords = interleave(encodeData(bytes, version), version)
  const dataBits = []
  for (const cw of codewords) for (let i = 7; i >= 0; i -= 1) dataBits.push((cw >>> i) & 1)

  // 之字形放置（跳过第 6 列），余量位补 0
  let bitIndex = 0
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vert = 0; vert < size; vert += 1) {
      for (let j = 0; j < 2; j += 1) {
        const x = right - j
        const upward = ((right + 1) & 2) === 0
        const y = upward ? size - 1 - vert : vert
        if (isFunction[y][x]) continue
        let dark = false
        if (bitIndex < dataBits.length) dark = dataBits[bitIndex] === 1
        bitIndex += 1
        modules[y][x] = dark
      }
    }
  }
  // 余量位（版本 2–6 共 7 位）落成 0 后不参与掩码？规范要求余量位与数据位一起做掩码，统一走一遍。
  // 重新放置以便对包含余量位的所有数据区域应用掩码 0。
  const isData = (x, y) => !isFunction[y][x]
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      if (isData(x, y) && (x + y) % 2 === 0) modules[y][x] = !modules[y][x]
    }
  }
  // 注意：上面掩码前，余量位已经被当作 0 放置，所以掩码后变成 1，符合规范。
  drawFormat(0)
  return modules
}

/** 渲染成 SVG 字符串（带 4 模块静区）；颜色走 currentColor，适配明暗主题。 */
export function qrSvg(text, { moduleSize = 5, quiet = 4 } = {}) {
  const matrix = qrMatrix(text)
  const dim = matrix.length
  const full = dim + quiet * 2
  const parts = []
  for (let y = 0; y < dim; y += 1) {
    for (let x = 0; x < dim; x += 1) {
      if (matrix[y][x]) parts.push(`M${x + quiet},${y + quiet}h1v1h-1z`)
    }
  }
  const px = full * moduleSize
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${full} ${full}" width="${px}" height="${px}" shape-rendering="crispEdges" role="img" aria-label="登录二维码"><rect width="${full}" height="${full}" fill="#fff"/><path d="${parts.join('')}" fill="#000"/></svg>`
}

/** 传给 <img src> 的 data URL，客户端不用再拼 SVG。 */
export function qrDataUrl(text) {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(qrSvg(text))}`
}


