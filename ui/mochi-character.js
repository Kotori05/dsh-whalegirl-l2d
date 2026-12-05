// DeepFish model adapter for the pinned Mochi2D browser runtime.
const clamp = (value, min, max) => Math.min(max, Math.max(min, value))
const approach = (value, target, dt, rate) => value + (target - value) * (1 - Math.exp(-dt * rate))
const stem = (path, suffix) => path.split(/[\\/]/).at(-1).replace(suffix, '')
const shapePresets = {
  small: { expression: '体型1', zoom: 1.626, centerY: .319, aspect: 340 / 620, anchorY: -.2845, reach: 1 },
  chibi: { expression: '体型2', zoom: 3.4, centerY: .53, aspect: 1, anchorY: .3124, reach: .45 },
  full: { zoom: 1, centerY: 0, aspect: 340 / 680, anchorY: -.92, reach: 1.7 },
}
const outfits = new Map([
  ['长裙', '裙子切换'], ['胸口衣服', '胸口衣服'], ['脱鞋', '脱鞋'], ['收起尾巴', '尾巴开关'],
  ['黑框眼镜', '黑框眼镜'], ['单片眼镜', '单片眼镜'], ['钢盆', '钢盆'], ['兔牙', '兔牙'],
])
const handMotions = new Set(['默认手切举手', '举手切默认手', '竖手指切出来动画', '竖手指切回默认', '狗尾草切换出来', '狗尾草切回默认手'])
const leftHand = new Set(['默认手切举手', '举手切默认手'])
const trackerParameters = {
  FaceAngleX: 'ParamAngleX', FaceAngleY: 'ParamAngleY', FaceAngleZ: 'ParamAngleZ',
  EyeRightX: 'ParamEyeBallX', EyeRightY: 'ParamEyeBallY', LeanInput: 'ParamBodyAngleY',
}
const moodPresets = {
  happy: { ParamMouthForm: .8, EyeSmile: .8 },
  think: { ParamBrowLY: .23, ParamBrowRY: .23, FaceAngleZ: 6 },
  sad: { ParamMouthForm: -.55, BrowInnerUp: .7 },
  sleepy: { EyeOpen: .35, FaceAngleY: -9 },
  angry: { ParamMouthForm: -.5, ParamBrowLY: -.55, ParamBrowRY: -.55 },
  serious: { ParamBrowLY: -.35, ParamBrowRY: -.35 },
  shy: { ParamMouthForm: .4, FaceAngleY: -6 },
  surprised: { EyeOpen: 1.25, ParamMouthOpenY: .4, BrowInnerUp: .6 },
  smug: { ParamMouthForm: .55, MouthX: .45, EyeOpen: .72 },
}
const moodExpressions = { shy: '脸红', angry: '黑脸', surprised: '流冷汗' }
const viewParameters = new Set(['ViewX', 'ViewY', 'ViewRoll', 'ViewSquash'])

function modelFilePath(path) {
  const segments = path.replaceAll('\\', '/').split('/')
  if (segments[0] === '' || segments.some((part) => part === '..' || /[:\u0000-\u001f]/u.test(part))) {
    throw new Error('Model assets must be relative to the model directory')
  }
  return segments.filter((part) => part && part !== '.').join('/')
}

function createFileSource(modelUrl, signal, FileNotFoundError) {
  const page = new URL(document.baseURI)
  const model = new URL(modelUrl, page)
  if (model.origin !== location.origin || !['http:', 'https:'].includes(model.protocol) || model.username || model.password) {
    throw new Error('The model URL must use the page origin')
  }
  const settings = modelFilePath(decodeURIComponent(model.pathname.split('/').at(-1)))
  const urls = new Map([[settings, model]])
  const pending = new Map()
  const label = 'DeepFish model directory'
  return {
    label,
    settings,
    list: () => [...urls.keys()],
    allow(path) {
      if (typeof path !== 'string' || !path) return
      const file = modelFilePath(path)
      if (!file || urls.has(file)) return
      // Encode filenames, including literal percent signs, and retain both the model revision and page ticket.
      const url = new URL(file.split('/').map(encodeURIComponent).join('/'), model)
      url.search = model.search
      urls.set(file, url)
    },
    async read(path) {
      signal.throwIfAborted()
      const file = modelFilePath(path)
      const url = urls.get(file)
      if (!url) throw new FileNotFoundError(path, label)
      let task = pending.get(file)
      if (!task) {
        task = (async () => {
          const response = await fetch(url, { signal, mode: 'same-origin', redirect: 'error', referrerPolicy: 'no-referrer' })
          if (!response.ok) throw new Error(`Could not load ${file} (HTTP ${response.status})`)
          return new Uint8Array(await response.arrayBuffer())
        })()
        pending.set(file, task)
        task.catch(() => pending.delete(file))
      }
      const bytes = await task
      signal.throwIfAborted()
      return bytes
    },
  }
}

const decodeJson = (bytes) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))

async function optionalAsset(file, signal, load) {
  try {
    return await load()
  } catch (error) {
    signal.throwIfAborted()
    console.warn(`Mochi2D skipped ${file}`, error)
    return undefined
  }
}

async function loadAssets(source, supplemental, signal) {
  const manifest = decodeJson(await source.read(source.settings))
  const references = manifest?.FileReferences
  if (typeof references?.Moc !== 'string' || !references.Moc || !Array.isArray(references.Textures)) {
    throw new Error('Invalid model3.json file references')
  }
  const { expressions, motions } = filesFromManifest(references, supplemental)
  const soundFiles = Object.values(references.Motions ?? {}).flatMap((entries) =>
    Array.isArray(entries) ? entries.map((entry) => entry?.Sound) : [])
  for (const file of [references.Moc, references.Physics, references.Pose, references.DisplayInfo,
    references.UserData, references.MotionSync, ...references.Textures, ...soundFiles,
    ...expressions.map(({ file }) => file), ...motions.map(({ file }) => file), supplemental.tracker]) source.allow(file)
  const [tracker, expressionsData] = await Promise.all([
    supplemental.tracker ? optionalAsset(supplemental.tracker, signal, () => source.read(supplemental.tracker).then(decodeJson)) : undefined,
    Promise.all(expressions.map((entry) => optionalAsset(entry.file, signal, async () => {
      const data = decodeJson(await source.read(entry.file))
      if (!Array.isArray(data?.Parameters)) throw new Error('Invalid expression parameters')
      return { ...entry, data }
    }))),
  ])
  return { manifest, tracker, expressionsData: expressionsData.filter(Boolean), motions, textures: references.Textures }
}

function textureBytes(width, height) {
  let bytes = 4 * width * height
  while (width > 1 || height > 1) {
    width = Math.max(1, Math.floor(width / 2))
    height = Math.max(1, Math.floor(height / 2))
    bytes += 4 * width * height
  }
  return bytes
}

function textureBudget(sizes, scale, maxSize) {
  if (scale === 1 || sizes.length === 0) return 'full'
  // MochiView fits each texture to GL's size limit, then budgets the set including mipmaps.
  const fullBytes = sizes.reduce((total, { width, height }) => {
    const fit = Math.min(1, maxSize / width, maxSize / height)
    return total + textureBytes(Math.max(1, Math.floor(width * fit)), Math.max(1, Math.floor(height * fit)))
  }, 0)
  return Math.max(4 * sizes.length, fullBytes * scale ** 2) / 2 ** 20
}

function filesFromManifest(references, supplemental) {
  const expressions = new Map()
  const motions = new Map()
  function expression(file, name) {
    if (typeof file !== 'string' || !file) return
    const entry = expressions.get(file) ?? { file, names: [stem(file, /\.exp3\.json$/i)] }
    if (typeof name === 'string' && name) entry.names.push(name)
    expressions.set(file, entry)
  }
  for (const item of Array.isArray(references.Expressions) ? references.Expressions : []) expression(item?.File, item?.Name)
  for (const file of Array.isArray(supplemental.expressions) ? supplemental.expressions : []) expression(file)
  function motion(file, group, index, fadeIn, fadeOut) {
    if (typeof file !== 'string' || !file) return
    const name = stem(file, /\.motion3\.json$/i)
    const entry = motions.get(file) ?? { file, name, names: [name], idle: name.toUpperCase() === 'IDLE' }
    if (group) {
      entry.names.push(`${group}_${index}`)
      if (index === 0) entry.names.push(group)
      entry.idle ||= group.toLowerCase() === 'idle'
      entry.fadeIn = fadeIn
      entry.fadeOut = fadeOut
    }
    motions.set(file, entry)
  }
  for (const [group, entries] of Object.entries(references.Motions ?? {})) {
    if (!Array.isArray(entries)) continue
    entries.forEach((item, index) => motion(item?.File, group, index, item?.FadeInTime, item?.FadeOutTime))
  }
  for (const file of Array.isArray(supplemental.motions) ? supplemental.motions : []) motion(file)
  return { expressions: [...expressions.values()], motions: [...motions.values()] }
}
function parameterIds(manifest, name) {
  const ids = manifest.Groups?.find?.((group) => group.Name === name && group.Target === 'Parameter')?.Ids
  return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : []
}

function expressionData(entries, tracker) {
  const aliases = new Map()
  const expressions = new Map()
  const hotkeys = Array.isArray(tracker?.Hotkeys) ? tracker.Hotkeys : []
  const fades = new Map(hotkeys.filter((entry) => typeof entry?.File === 'string' && Number.isFinite(entry.FadeSecondsAmount))
    .map((entry) => [stem(entry.File, /\.exp3\.json$/i), entry.FadeSecondsAmount]))
  for (const { file, names, data } of entries) {
    const key = stem(file, /\.exp3\.json$/i)
    const parameters = data.Parameters.filter((entry) => typeof entry?.Id === 'string' && Number.isFinite(entry.Value))
    const fade = Number.isFinite(data.FadeInTime) && data.FadeInTime >= 0 ? data.FadeInTime : .5
    const fadeOut = Number.isFinite(data.FadeOutTime) && data.FadeOutTime >= 0 ? data.FadeOutTime : fade
    const override = fades.get(key)
    expressions.set(key, { parameters, fadeIn: Math.max(.05, override ?? fade), fadeOut: Math.max(.05, override ?? fadeOut), weight: 0 })
    for (const name of names) aliases.set(name, key)
  }
  return { aliases, expressions }
}

function trackKeys(words) {
  const keys = []
  for (const word of words) {
    const match = /^([^:]+):([^:]+)$/.exec(word)
    if (!match) return null
    const time = Number(match[1])
    const value = Number(match[2])
    if (!Number.isFinite(time) || !Number.isFinite(value) || time < 0 || time < (keys.at(-1)?.[0] ?? 0)) return null
    keys.push([time, value])
  }
  return keys.length >= 2 && keys.at(-1)[0] > 0 ? keys : null
}

function sampleTrack(track, now) {
  const elapsed = Math.max(0, (now - track.start) / 1000)
  if (elapsed >= track.end && !track.loop) return undefined
  const time = track.loop ? elapsed % track.end : elapsed
  const keys = track.keys
  let next = 1
  while (next < keys.length - 1 && keys[next][0] < time) next += 1
  const [fromTime, from] = keys[next - 1]
  const [toTime, to] = keys[next]
  const part = clamp((time - fromTime) / Math.max(.0001, toTime - fromTime), 0, 1)
  return from + (to - from) * part * part * (3 - 2 * part)
}

function sampleCurve({ points, kinds, starts }, time, restricted) {
  for (let segment = 0; segment < kinds.length; segment += 1) {
    const kind = kinds[segment]
    const from = starts[segment] * 2
    const to = from + (kind === 1 ? 6 : 2)
    if (points[to] <= time) continue
    if (kind === 2) return points[from + 1]
    if (kind === 3) return points[to + 1]
    let t = clamp((time - points[from]) / (points[to] - points[from]), 0, 1)
    if (kind === 0) return points[from + 1] + t * (points[to + 1] - points[from + 1])
    const bezier = (offset, u) => {
      const v = 1 - u
      return points[from + offset] * v ** 3 + 3 * points[from + offset + 2] * v ** 2 * u +
        3 * points[from + offset + 4] * v * u ** 2 + points[to + offset] * u ** 3
    }
    if (!restricted && t > 0 && t < 1) {
      let lo = 0, hi = 1
      for (let step = 0; step < 16; step += 1) {
        t = (lo + hi) * .5
        if (bezier(0, t) < time) lo = t
        else hi = t
      }
    }
    return bezier(1, t)
  }
  return points.at(-1)
}

const fadeWeight = (time, duration) => duration === 0 ? 1 : .5 - .5 * Math.cos(Math.PI * clamp(time / duration, 0, 1))
const validFade = (value, fallback) => Number.isFinite(value) && value >= 0 ? value : fallback

function modelLayout(layout, width, height) {
  const entries = Object.entries(layout ?? {}).filter(([, value]) => Number.isFinite(value))
    .map(([key, value]) => [key.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase(), value])
  let scale = 2 / height
  for (const [key, value] of entries) {
    if (key === 'width' && value > 0) scale = value / width
    if (key === 'height' && value > 0) scale = value / height
  }
  let x = 0, y = 0
  for (const [key, value] of entries) {
    if (key === 'x' || key === 'left') x = value
    if (key === 'y' || key === 'top') y = value
    if (key === 'right') x = value - width * scale
    if (key === 'bottom') y = value - height * scale
    if (key === 'center_x') x = value - width * scale / 2
    if (key === 'center_y') y = value - height * scale / 2
  }
  return { x, y, scale }
}

/** Load a model and create a controller. Hit testing and pointer input use canvas-local CSS pixels. */
export async function createMochiCharacter(canvas, options = {}) {
  const { modelUrl, supplemental = {}, signal, onFrame, onError } = options
  if (!modelUrl) throw new Error('A model3.json URL is required')
  signal?.throwIfAborted()
  const { MochiView, MOCHI2D_VERSION, readTextureHeader, FileNotFoundError } = await import('./mochi-runtime.js')
  if (MOCHI2D_VERSION !== '0.24.1') throw new Error(`Expected Mochi2D 0.24.1, found ${MOCHI2D_VERSION}`)
  signal?.throwIfAborted()

  // MochiView reuses this context. Keeping its default framebuffer lets the shell read the last
  // presented alpha synchronously in forwarded Electron mouse events, outside the draw task.
  const gl = canvas.getContext('webgl2', {
    alpha: true, premultipliedAlpha: true, preserveDrawingBuffer: true, antialias: true, stencil: true, depth: false,
  })
  if (!gl?.getContextAttributes()?.preserveDrawingBuffer) throw new Error('DeepFish requires a preserved WebGL 2 buffer')
  const maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE)
  const [maxViewportWidth, maxViewportHeight] = gl.getParameter(gl.MAX_VIEWPORT_DIMS)
  const maxWidth = Math.min(maxViewportWidth, maxTextureSize)
  const maxHeight = Math.min(maxViewportHeight, maxTextureSize)
  const loadController = new AbortController()
  const loadSignal = signal ? AbortSignal.any([signal, loadController.signal]) : loadController.signal
  const source = createFileSource(modelUrl, loadSignal, FileNotFoundError)
  let view, model, stagedView, textureSizes
  let textureScale = clamp(Number(options.textureScale ?? options.tex_scale) || 1, .25, 1)
  let pendingTextureScale = textureScale, textureReload
  let disposed = false, running = false, hasFrame = false, raf = 0
  const originalVisibility = canvas.style.visibility

  function stop() {
    running = false
    cancelAnimationFrame(raf)
    raf = 0
  }
  function dispose() {
    if (disposed) return
    disposed = true
    hasFrame = false
    stop()
    loadController.abort()
    signal?.removeEventListener('abort', dispose)
    canvas.style.visibility = originalVisibility
    stagedView?.dispose()
    view?.dispose()
  }
  function reportRenderError(error) {
    if (disposed) return
    stop()
    hasFrame = false
    onError?.(error)
  }
  async function loadView(scale) {
    const candidate = new MochiView(canvas, {
      autoStart: false, autoResize: false, look: 'off', fit: 1,
      background: 'transparent', maskMeshes: 'all',
      textureBudget: textureBudget(textureSizes, scale, maxTextureSize),
      runtime: { lipSyncFallback: false },
    })
    stagedView = candidate
    try {
      const loaded = await candidate.load(source, { settings: source.settings })
      loadSignal.throwIfAborted()
      loaded.stopMotions()
      for (const effect of ['idle', 'eyeBlink', 'look', 'breath', 'expressions', 'lipSync', 'motionSync']) {
        loaded.setEffect(effect, false)
      }
      candidate.on('contextlost', () => {
        if (candidate === view) reportRenderError(new Error('Mochi2D WebGL context was lost'))
      })
      candidate.on('error', ({ error }) => { if (candidate === view) reportRenderError(error) })
      return { view: candidate, model: loaded }
    } catch (error) {
      candidate.dispose()
      if (stagedView === candidate) stagedView = undefined
      throw error
    }
  }

  signal?.addEventListener('abort', dispose, { once: true })
  const motions = new Map()
  const idleMotions = []
  let assets, aliases, expressions
  try {
    assets = await loadAssets(source, supplemental, loadSignal)
    const parsed = expressionData(assets.expressionsData, assets.tracker)
    aliases = parsed.aliases
    expressions = parsed.expressions
    textureSizes = await Promise.all(assets.textures.map(async (file) => readTextureHeader(file, await source.read(file))))
    const loaded = await loadView(textureScale)
    view = loaded.view
    model = loaded.model
    stagedView = undefined
    const entries = await Promise.all(assets.motions.map((entry) => optionalAsset(entry.file, loadSignal, async () => {
      const motion = await model.runtime.loadMotion(entry.file)
      const isHand = handMotions.has(entry.name)
      return { ...entry, motion, loop: entry.name.toUpperCase() === 'IDLE' && motion.duration > 0,
        fadeIn: isHand ? .2 : validFade(entry.fadeIn, motion.fadeIn),
        fadeOut: isHand ? 0 : validFade(entry.fadeOut, motion.fadeOut),
        left: leftHand.has(entry.name), curveIds: new Set(motion.curves.filter(({ target }) => target === 'Parameter').map(({ id }) => id)) }
    })))
    for (const entry of entries.filter(Boolean)) {
      for (const name of entry.names) motions.set(name, entry)
      if (entry.idle) idleMotions.push(entry)
    }
    loadSignal.throwIfAborted()
  } catch (error) {
    dispose()
    throw error
  }

  const deepFishShapes = aliases.has('体型1') && aliases.has('体型2')
  const parameters = model.parameters
  const parameterIndexes = new Map(parameters.map(({ id }, index) => [id, index]))
  const indexOf = (id) => parameterIndexes.get(id)
  const motionValues = Float64Array.from(parameters, ({ default: value }) => value)
  const values = motionValues.slice()
  const parts = new Set(model.parts.map(({ id }) => id))
  const motionParts = new Map()
  const motionLayers = { idle: [], left: [], gesture: [] }
  const set = (id, value, weight = 1) => {
    const index = indexOf(id)
    if (index === undefined) return
    const { min, max } = parameters[index]
    values[index] = clamp(values[index] + (clamp(value, min, max) - values[index]) * weight, min, max)
  }
  const add = (id, value, weight = 1) => {
    const index = indexOf(id)
    if (index !== undefined) set(id, values[index] + value * weight)
  }
  const multiply = (id, value, weight = 1) => {
    const index = indexOf(id)
    if (index !== undefined) set(id, values[index] * (1 + (value - 1) * weight))
  }
  const minValue = (id, value) => {
    const index = indexOf(id)
    if (index !== undefined && values[index] < value) set(id, value)
  }

  const trackedParameters = Array.isArray(assets.tracker?.ParameterSettings) ? assets.tracker.ParameterSettings : []
  const trackerMappings = trackedParameters.filter((data) =>
    data && Object.hasOwn(trackerParameters, data.Input) && parameterIndexes.has(data.OutputLive2D) &&
    [data.InputRangeLower, data.InputRangeUpper, data.OutputRangeLower, data.OutputRangeUpper].every(Number.isFinite),
  ).map((data) => ({ data, value: undefined }))
  const mappedInputs = new Set(trackerMappings.map(({ data }) => data.Input))
  const blinkIds = parameterIds(assets.manifest, 'EyeBlink')
  if (!blinkIds.length) blinkIds.push('ParamEyeLOpen', 'ParamEyeROpen')
  const mouthIds = parameterIds(assets.manifest, 'LipSync')
  if (!mouthIds.length) mouthIds.push('ParamMouthOpenY')
  const state = { shape: 'small', scale: 1, hidden: false, fps: 60, followMouse: true, width: 0, height: 0 }
  const holds = new Map()
  const toggles = new Set()
  let worn = new Set()
  let baseOutfit = [], extraOutfit = []
  let tracks = []
  let customView, customAnchor
  let mood = 'idle', moodUntil = 0, moodWeight = 0
  let talkingUntil = 0, commandMouth, mouth = 0
  let lastDraw = 0, nextDraw = 0, elapsed = 0, simulationOffset = 0
  let blinkAt = 1.5, dartAt = 2, dartX = 0, dartY = 0, dartTargetX = 0, dartTargetY = 0
  let alive = 1, headRate = 10, eyeRate = 10, headX = 0, headY = 0, eyeX = 0, eyeY = 0
  let lookTarget = [0, 0], eyeTarget = null, swayX = 0, swayY = 0, swayTargetX = 0, swayTargetY = 0
  let background = [236, 240, 246], flatten = false, pausedAt = null, forcedSize
  const animationTime = (now) => (pausedAt ?? now) + simulationOffset
  let viewOffsets = {}
  const { left, right, bottom, top } = model.canvas
  const modelWidth = right - left, modelHeight = top - bottom
  const layout = modelLayout(assets.manifest.Layout, modelWidth, modelHeight)
  const pixel = new Uint8Array(4)
  let hitX = -1, hitY = -1, hitAlpha = 0

  function applyParameters(target) {
    for (const [index, { id }] of parameters.entries()) {
      if (target.getParameterBase(id) !== Math.fround(values[index])) target.setParameter(id, values[index])
    }
    for (const [id, opacity] of motionParts) target.setPartOpacity(id, opacity)
  }

  function queueMotion(layer, entry) {
    for (const item of layer) item.ends = Math.min(item.ends, elapsed + item.entry.fadeOut)
    layer.push({ entry, start: elapsed, ends: entry.loop ? Infinity : elapsed + entry.motion.duration })
  }

  function sampleMotions() {
    if (motionLayers.idle.length === 0 && idleMotions.length) {
      queueMotion(motionLayers.idle, motions.get('IDLE') ?? idleMotions[Math.floor(Math.random() * idleMotions.length)])
    }
    let updated = false
    for (const layer of ['idle', 'left', 'gesture']) {
      motionLayers[layer] = motionLayers[layer].filter(({ entry, start, ends }) => {
        if (elapsed > ends && (entry.loop || ends < start + entry.motion.duration)) return false
        const { motion, loop } = entry
        const localTime = elapsed - start
        const time = loop ? localTime % motion.duration : Math.min(localTime, motion.duration)
        const sample = (curve) => sampleCurve(curve, time, motion.restricted)
        const weight = fadeWeight(localTime, entry.fadeIn) * fadeWeight(ends - elapsed, entry.fadeOut)
        let blink, lipSync
        for (const curve of motion.curves) {
          if (curve.target === 'Model' && curve.id === 'EyeBlink') blink = sample(curve)
          if (curve.target === 'Model' && curve.id === 'LipSync') lipSync = sample(curve)
        }
        for (const curve of motion.curves) {
          const { id, target } = curve
          if (target === 'Parameter') {
            let value = sample(curve)
            if (blink !== undefined && blinkIds.includes(id)) value *= blink
            if (lipSync !== undefined && mouthIds.includes(id)) value += lipSync
            const fadeIn = validFade(curve.fadeIn, entry.fadeIn)
            const fadeOut = validFade(curve.fadeOut, entry.fadeOut)
            set(id, value, fadeWeight(localTime, fadeIn) * fadeWeight(ends - elapsed, fadeOut))
          } else if (target === 'PartOpacity') {
            const value = sample(curve)
            if (parameterIndexes.has(id)) set(id, value)
            else if (parts.has(id)) motionParts.set(id, clamp(value, 0, 1))
          }
        }
        if (blink !== undefined) for (const id of blinkIds) if (!entry.curveIds.has(id)) set(id, blink, weight)
        if (lipSync !== undefined) for (const id of mouthIds) if (!entry.curveIds.has(id)) set(id, lipSync, weight)
        updated = true
        return elapsed < ends
      })
    }
    return updated
  }

  function setShape(shape, scale = 1) {
    const nextShape = Object.hasOwn(shapePresets, shape) ? shape : 'small'
    const nextScale = clamp(Number(scale) || 1, .5, 2)
    if (state.shape === nextShape && state.scale === nextScale) return
    state.shape = nextShape
    state.scale = nextScale
    customView = customAnchor = undefined
  }
  function setOutfit(wearing, temporary) {
    baseOutfit = Array.isArray(wearing) ? [...wearing] : []
    extraOutfit = Array.isArray(temporary) ? [...temporary] : []
    worn = new Set([...baseOutfit, ...extraOutfit].map((name) => aliases.get(outfits.get(name) ?? name)).filter(Boolean))
  }
  function setHidden(hidden) {
    state.hidden = !!hidden
    canvas.style.visibility = state.hidden ? 'hidden' : ''
    if (state.hidden) hasFrame = false
  }
  function setMood(name, seconds = 6) {
    mood = Object.hasOwn(moodPresets, name) ? name : 'idle'
    moodUntil = performance.now() + 1000 * Math.max(0, Number(seconds) || 0)
  }
  function playMotion(name) {
    const motion = motions.get(name)
    if (!motion) return false
    queueMotion(motion.idle ? motionLayers.idle : motion.left ? motionLayers.left : motionLayers.gesture, motion)
    return true
  }

  function applyCommand(line, { at } = {}) {
    if (typeof line !== 'string') return false
    const [command, ...words] = line.trim().split(/\s+/u)
    const [id, operand] = words
    const values = words.map(Number)
    const numbers = (size) => values.length === size && values.every(Number.isFinite)
    switch (command) {
      case 'exp': {
        const name = aliases.get(words.slice(0, -1).join(' '))
        if (!name || !['0', '1'].includes(words.at(-1))) return false
        if (words.at(-1) === '0') toggles.delete(name)
        else toggles.add(name)
        return true
      }
      case 'motion': return playMotion(words.join(' '))
      case 'set':
      case 'live': {
        const target = Number(operand)
        if (!id || !Number.isFinite(target)) return false
        const previous = holds.get(id)
        const live = command === 'live'
        holds.set(id, { target, on: true, weight: live ? 1 : previous?.weight ?? 0,
          value: !live && previous?.weight >= .01 ? previous.value : target })
        return true
      }
      case 'clear': {
        const hold = holds.get(id)
        if (hold) hold.on = false
        return !!id
      }
      case 'clearall':
        for (const hold of holds.values()) hold.on = false
        toggles.clear()
        return true
      case 'anim':
      case 'animloop': {
        const keys = trackKeys(words.slice(1))
        if (!id || !keys) return false
        const delay = Number.isFinite(at) ? Math.max(0, Date.now() - at) : 0
        tracks.push({ id, keys, start: animationTime(performance.now()) - delay, end: keys.at(-1)[0], loop: command === 'animloop' })
        return true
      }
      case 'animstop': {
        const now = animationTime(performance.now())
        for (const track of tracks) {
          if (track.loop) track.start = now - ((now - track.start) % (track.end * 1000))
          track.loop = false
        }
        return true
      }
      case 'mouth':
        if (!numbers(1)) return false
        commandMouth = clamp(values[0], 0, 1)
        return true
      case 'alive':
        if (!numbers(1)) return false
        alive = clamp(values[0], 0, 1)
        return true
      case 'look':
        if (!numbers(2) && !numbers(4)) return false
        lookTarget = values.slice(0, 2)
        eyeTarget = values.length === 4 ? values.slice(2) : null
        return true
      case 'lookrate':
        if (!numbers(2)) return false
        headRate = clamp(values[0], .2, 40)
        eyeRate = clamp(values[1], .2, 40)
        return true
      case 'sway':
        if (!numbers(2)) return false
        swayTargetX = clamp(values[0] / 40, -30, 30)
        swayTargetY = clamp(values[1] / 40, -30, 30)
        return true
      case 'view':
        if (!numbers(3) || values[0] <= 0) return false
        customView = { zoom: values[0], centerX: values[1], centerY: values[2] }
        return true
      case 'anchor':
        if (!numbers(2)) return false
        customAnchor = { anchorY: values[0], reach: values[1] }
        return true
      case 'settle': {
        const now = performance.now()
        const time = animationTime(now)
        for (let frame = 1; frame <= 90; frame += 1) tick(1 / 60, now, time + frame * 1000 / 60)
        simulationOffset += 1500
        return true
      }
      case 'bg':
        if (!numbers(3)) return false
        background = values.map((value) => clamp(value, 0, 255))
        return true
      case 'alpha':
        if (!numbers(1)) return false
        flatten = values[0] === 0
        return true
      case 'pause':
        if (!numbers(1)) return false
        if (values[0] !== 0) pausedAt ??= performance.now()
        else if (pausedAt !== null) {
          simulationOffset -= performance.now() - pausedAt
          pausedAt = null
        }
        return true
      case 'fps':
        if (!numbers(1) || values[0] <= 0) return false
        state.fps = clamp(values[0], 1, 120)
        return true
      case 'resize':
        if (!numbers(2) || values.some((value) => value < 1)) return false
        forcedSize = values.map(Math.floor)
        return true
      case 'quit': stop(); return true
      default: return false
    }
  }

  function tick(dt, now, trackTime = animationTime(now)) {
    elapsed += dt
    values.set(motionValues)
    const motionUpdated = sampleMotions()
    motionValues.set(values)
    const preset = shapePresets[state.shape]
    const shape = deepFishShapes && aliases.get(preset.expression)
    const currentMood = now < moodUntil ? mood : 'idle'
    const moodExpression = aliases.get(moodExpressions[currentMood])
    for (const [name, expression] of expressions) {
      const desired = name === shape || name === moodExpression || toggles.has(name) || worn.has(name)
      const step = dt / (desired ? expression.fadeIn : expression.fadeOut)
      expression.weight = clamp(expression.weight + (desired ? step : -step), 0, 1)
      if (expression.weight === 0) continue
      for (const { Id, Value, Blend } of expression.parameters) {
        const apply = Blend === 'Multiply' ? multiply : Blend === 'Overwrite' ? set : add
        apply(Id, Value, expression.weight)
      }
    }

    headX = approach(headX, lookTarget[0], dt, headRate)
    headY = approach(headY, lookTarget[1], dt, headRate)
    eyeX = approach(eyeX, (eyeTarget ?? lookTarget)[0], dt, eyeRate)
    eyeY = approach(eyeY, (eyeTarget ?? lookTarget)[1], dt, eyeRate)
    if (elapsed >= dartAt) {
      dartAt = elapsed + 1.2 + 2.8 * Math.random()
      dartTargetX = (Math.random() - .5) * .24
      dartTargetY = (Math.random() - .5) * .16
    }
    dartX = approach(dartX, dartTargetX, dt, 25)
    dartY = approach(dartY, dartTargetY, dt, 25)
    const drift = (a, b, c) => Math.sin(elapsed * a) * .55 + Math.sin(elapsed * b) * .3 + Math.sin(elapsed * c) * .15
    const inputs = {
      FaceAngleX: headX * 22 + alive * 3 * drift(.37, .91, 1.73),
      FaceAngleY: headY * 16 + alive * 2 * drift(.29, .77, 1.41),
      FaceAngleZ: alive * 3.5 * drift(.23, .63, 1.19),
      EyeRightX: -.6 * (eyeX + alive * dartX),
      EyeRightY: .7 * (eyeY + alive * dartY),
    }
    const lids = new Map(blinkIds.map((id) => [id, 1]))
    function lid(id, open) {
      if (id === 'EyeOpen') {
        for (const [name, value] of lids) lids.set(name, value * Math.max(0, open))
        return true
      }
      if (!lids.has(id)) return false
      lids.set(id, lids.get(id) * Math.max(0, open))
      return true
    }
    const direct = []
    viewOffsets = {}
    function layer(id, value, weight, additive) {
      if (Object.hasOwn(inputs, id) || mappedInputs.has(id)) inputs[id] = (inputs[id] ?? 0) + value * weight
      else if (viewParameters.has(id)) viewOffsets[id] = (viewOffsets[id] ?? 0) + value * weight
      else if (!lid(id, 1 + (additive ? value : (value - 1) * weight))) direct.push({ id, value, weight, additive })
    }
    moodWeight = approach(moodWeight, currentMood === 'idle' ? 0 : 1, dt, 11)
    if (moodWeight > .01) {
      for (const [id, value] of Object.entries(moodPresets[mood] ?? {})) layer(id, value, moodWeight, false)
    }
    for (const [id, hold] of holds) {
      hold.weight = approach(hold.weight, hold.on ? 1 : 0, dt, 1 / .15)
      hold.value = approach(hold.value, hold.target, dt, 1 / .15)
      if (!hold.on && hold.weight < .01) holds.delete(id)
      else layer(id, hold.value, hold.weight, false)
    }
    let eyeAnimation = false
    tracks = tracks.filter((track) => {
      const value = sampleTrack(track, trackTime)
      if (value === undefined) return false
      if (lids.has(track.id)) eyeAnimation = true
      layer(track.id, value, 1, true)
      return true
    })
    for (const mapping of trackerMappings) {
      const data = mapping.data
      const value = inputs[data.Input] ?? 0
      const span = data.InputRangeUpper - data.InputRangeLower
      let part = span ? (value - data.InputRangeLower) / span : 0
      if (data.ClampInput) part = clamp(part, 0, 1)
      let target = data.OutputRangeLower + part * (data.OutputRangeUpper - data.OutputRangeLower)
      if (data.ClampOutput) target = clamp(target, Math.min(data.OutputRangeLower, data.OutputRangeUpper), Math.max(data.OutputRangeLower, data.OutputRangeUpper))
      const lag = data.Smoothing * .005
      mapping.value = mapping.value === undefined || !(lag > 0) ? target : approach(mapping.value, target, dt, 1 / lag)
      set(data.OutputLive2D, mapping.value)
    }
    for (const [id, value] of Object.entries(inputs)) {
      if (mappedInputs.has(id)) continue
      const parameter = indexOf(id) !== undefined ? id : trackerParameters[id]
      const fallbackValue = id === 'EyeRightX' && parameter !== id && !deepFishShapes ? -value : value
      add(parameter, fallbackValue)
    }
    for (const { id, value, weight, additive } of direct) {
      const apply = additive ? add : set
      if (id === 'EyeSmile' && indexOf(id) === undefined) {
        apply('ParamEyeLSmile', value, weight)
        apply('ParamEyeRSmile', value, weight)
      } else apply(indexOf(id) === undefined ? trackerParameters[id] ?? id : id, value, weight)
    }
    swayX = approach(swayX, swayTargetX, dt, 8)
    swayY = approach(swayY, swayTargetY, dt, 8)
    swayTargetX *= Math.exp(-dt * 6)
    swayTargetY *= Math.exp(-dt * 6)
    add('PositionX', swayX)
    add('PositionY', swayY)
    add('AngleZ', -swayX * .4)
    const mouthTarget = commandMouth ?? (now < talkingUntil ? .29 + .17 * Math.sin(now * .024) : 0)
    mouth = approach(mouth, mouthTarget, dt, mouthTarget > mouth ? 30 : 16)
    if (mouth > .01) {
      for (const id of mouthIds) minValue(id, mouth)
      minValue('JawOpen', mouth * .6)
    }

    const blinkElapsed = elapsed - blinkAt
    if (blinkElapsed > .16) blinkAt = elapsed + 2.1 + Math.random() * 2.2
    const blink = eyeAnimation || (!deepFishShapes && motionUpdated) || blinkElapsed < 0 || blinkElapsed > .16
      ? 1 : 1 - Math.sin(blinkElapsed * Math.PI / .16)
    for (const [id, open] of lids) multiply(id, open * blink)
    set('ParamBreath', .5 + .5 * Math.sin(elapsed * 2 * Math.PI / 3.2345))
    applyParameters(model)
    view.advance(dt, { draw: false })
  }

  function draw() {
    const rect = canvas.getBoundingClientRect()
    state.width = rect.width
    state.height = rect.height
    if (state.hidden || gl.isContextLost()) {
      hasFrame = false
      return
    }
    const dpr = Math.min(2, globalThis.devicePixelRatio || 1)
    const width = clamp(forcedSize?.[0] ?? Math.round(rect.width * dpr), 1, maxWidth)
    const height = clamp(forcedSize?.[1] ?? Math.round(rect.height * dpr), 1, maxHeight)
    const squash = clamp(viewOffsets.ViewSquash ?? 0, -.8, .8)
    const stretchX = 1 + squash * .6, stretchY = 1 - squash
    // The CSS canvas stays fixed. Adjust the drawing-buffer aspect ratio to stretch the image
    // when it is presented. This also keeps the click-through sample in the scaled canvas.
    const bufferScale = Math.min(1, maxWidth * stretchX / width, maxHeight * stretchY / height)
    const bufferWidth = Math.max(1, Math.round(width * bufferScale / stretchX))
    const bufferHeight = Math.max(1, Math.round(height * bufferScale / stretchY))
    if (canvas.width !== bufferWidth) canvas.width = bufferWidth
    if (canvas.height !== bufferHeight) canvas.height = bufferHeight

    const preset = shapePresets[state.shape]
    const aspect = width / height
    const { zoom, centerX = 0, centerY } = customView ?? (deepFishShapes
      ? { zoom: preset.zoom * Math.min(1, aspect / preset.aspect), centerY: preset.centerY }
      : { zoom: .94 * Math.min(1, aspect * modelHeight / modelWidth), centerY: 0 })
    const anchorY = customAnchor?.anchorY ?? (deepFishShapes ? preset.anchorY : -.92)
    const reach = customAnchor?.reach ?? (deepFishShapes ? preset.reach : 1)
    const scale = customView ? 1 : state.scale / 1.5
    const rotation = viewOffsets.ViewRoll ?? 0
    const radians = rotation * Math.PI / 180
    const c = Math.cos(radians), s = Math.sin(radians)
    const x = s * anchorY + ((viewOffsets.ViewX ?? 0) * reach - centerX) / stretchX
    const y = -c * anchorY + (anchorY + (viewOffsets.ViewY ?? 0) * reach - centerY) / stretchY
    const fitted = Math.min(bufferWidth / modelWidth, bufferHeight / modelHeight)
    view.setView({
      zoom: height * bufferScale * .5 * zoom * scale * layout.scale / fitted,
      x: (-c * x - s * y - layout.x) / layout.scale - (left + right) / 2,
      y: (s * x - c * y - layout.y) / layout.scale - (bottom + top) / 2,
      rotation,
    })
    view.background = flatten ? `rgb(${background.join(',')})` : 'transparent'
    view.draw()
    hasFrame = true
    hitX = hitY = -1
    onFrame?.(state)
  }

  function alphaAt(x, y) {
    if (!hasFrame || state.hidden || gl.isContextLost() || !Number.isFinite(x) || !Number.isFinite(y) ||
      x < 0 || y < 0 || x >= state.width || y >= state.height) return 0
    const px = Math.floor(x * gl.drawingBufferWidth / state.width)
    const py = gl.drawingBufferHeight - 1 - Math.floor(y * gl.drawingBufferHeight / state.height)
    if (px !== hitX || py !== hitY) {
      const previous = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING)
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null)
      try {
        pixel[3] = 0
        gl.readPixels(px, py, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel)
      } finally {
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, previous)
      }
      hitX = px
      hitY = py
      hitAlpha = pixel[3]
    }
    return hitAlpha
  }

  function frame(now) {
    if (!running) return
    try {
      if (now >= nextDraw - .5) {
        const interval = 1000 / state.fps
        nextDraw = now - nextDraw > interval ? now + interval : nextDraw + interval
        if (pausedAt === null) tick(clamp((now - lastDraw) / 1000, 0, .08), now)
        lastDraw = now
        if (!state.hidden) draw()
      }
      if (running) raf = requestAnimationFrame(frame)
    } catch (error) {
      reportRenderError(error)
    }
  }
  function start() {
    if (disposed || running) return
    const now = performance.now()
    lastDraw = nextDraw = now
    try {
      if (gl.isContextLost()) throw new Error('Mochi2D WebGL context was lost')
      // Apply initial shape/props and settle physics before the first browser-visible frame.
      if (!hasFrame && elapsed === 0) for (let frame = 0; frame < 45; frame += 1) tick(1 / 60, now)
      draw()
    } catch (error) {
      dispose()
      throw error
    }
    if (!disposed) {
      running = true
      raf = requestAnimationFrame(frame)
    }
  }
  function setPointer(x, y) {
    if (!state.followMouse && Number.isFinite(x) && Number.isFinite(y)) return
    lookTarget = Number.isFinite(x) && Number.isFinite(y) && state.width && state.height
      ? [clamp(x / state.width * 2 - 1, -1, 1), clamp(1 - y / state.height * 2, -1, 1)] : [0, 0]
    eyeTarget = null
  }
  function setTextureScale(value) {
    if (disposed || !Number.isFinite(value)) return Promise.resolve()
    pendingTextureScale = clamp(value, .25, 1)
    if (textureReload || pendingTextureScale === textureScale) return textureReload ?? Promise.resolve()
    textureReload = (async () => {
      while (!disposed && pendingTextureScale !== textureScale) {
        const requested = pendingTextureScale
        const next = await loadView(requested)
        try {
          if (disposed || requested !== pendingTextureScale) continue
          applyParameters(next.model)
          const physics = model.savePhysicsState()
          if (physics) next.model.restorePhysicsState(physics)
          next.view.advance(0, { draw: false })
          view.dispose()
          view = next.view
          model = next.model
          textureScale = requested
          if (hasFrame) draw()
        } finally {
          if (next.view !== view) next.view.dispose()
          stagedView = undefined
        }
      }
    })().finally(() => { textureReload = undefined })
    return textureReload
  }

  function applyVisualState(config = {}) {
    if (config.shape !== undefined || config.scale !== undefined) setShape(config.shape ?? state.shape, config.scale ?? state.scale)
    if (config.wearing !== undefined || config.outfit !== undefined || config.temporary_outfit !== undefined) {
      setOutfit(config.wearing ?? config.outfit ?? baseOutfit, config.temporary_outfit ?? extraOutfit)
    }
    if (typeof config.hidden === 'boolean') setHidden(config.hidden)
    if (Number.isFinite(config.fps)) state.fps = clamp(config.fps, 1, 120)
    if (typeof config.follow_mouse === 'boolean') {
      state.followMouse = config.follow_mouse
      if (!state.followMouse) setPointer(null, null)
    }
    const scale = config.textureScale ?? config.tex_scale
    if (Number.isFinite(scale)) void setTextureScale(scale).catch((error) => { if (!disposed) onError?.(error) })
  }
  function performAction({ commands, at } = {}) {
    // Scored actions arrive through render-commands. Mood/vector fields drive the procedural fallback.
    if (Array.isArray(commands)) for (const command of commands) applyCommand(command, { at })
  }

  setShape(options.shape, options.scale ?? 1.5)
  applyVisualState(options)
  return {
    start, stop, dispose, state, alphaAt, hitTest: (x, y) => alphaAt(x, y) >= 16,
    applyCommand, performAction, applyVisualState, setShape, setOutfit, setHidden, setMood, setPointer, setTextureScale,
    setSaying(seconds = 2.5) { talkingUntil = performance.now() + 1000 * Math.max(0, Number(seconds) || 0); commandMouth = undefined },
    poke() { setMood('happy', 2.5) },
  }
}
