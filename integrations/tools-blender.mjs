// Headless Blender tools (3.6, 4.x, 5.x). Every call starts a fresh background Blender with
// factory settings and auto-run scripts disabled; the Python driver below is written to a
// per-run temp directory so this module stays a single distributable file.
import { accessSync, constants, readdirSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, extname, join, relative } from 'node:path'
import {
  ToolError, attachFile, defineTool, jsonPart, maxFileBytes, mimeFor, policyResolver, runProcess, spawnFailure, whichSync,
} from './tools-workspace.mjs'
function executable(path) {
  try {
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) return false
    if (process.platform !== 'win32') accessSync(path, constants.X_OK)
    return true
  } catch { return false }
}
export function findBlenderCommand(env = process.env, platform = process.platform) {
  const explicit = env.BLENDER_PATH || env.BLENDER
  if (explicit) return executable(explicit) ? [explicit] : null
  const onPath = whichSync('blender', env)
  if (onPath) return [onPath]
  const candidates = []
  if (platform === 'darwin') {
    candidates.push('/Applications/Blender.app/Contents/MacOS/blender', join(homedir(), 'Applications/Blender.app/Contents/MacOS/blender'))
  } else if (platform === 'win32') {
    for (const base of [env.ProgramFiles, env['ProgramFiles(x86)']]) {
      if (!base) continue
      const foundation = join(base, 'Blender Foundation')
      let versions = []
      try { versions = readdirSync(foundation).sort((a, b) => b.localeCompare(a, undefined, { numeric: true })) } catch {}
      for (const version of versions) candidates.push(join(foundation, version, 'blender.exe'))
    }
  } else {
    candidates.push('/snap/bin/blender', '/usr/bin/blender', '/usr/local/bin/blender', '/opt/blender/blender')
  }
  for (const candidate of candidates) if (executable(candidate)) return [candidate]
  return null
}
const opNames = [
  'clear_scene', 'add_primitive', 'transform_object', 'delete_object', 'set_material', 'add_modifier', 'setup_lighting', 'setup_camera',
]
const exportFormats = {
  glb: ['.glb'], gltf: ['.gltf'], obj: ['.obj'], fbx: ['.fbx'], stl: ['.stl'], ply: ['.ply'],
  usd: ['.usd', '.usda', '.usdc', '.usdz'],
}
const exportNames = Object.keys(exportFormats)
const removeDir = dir => rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 }).catch(() => {})
const shown = (root, policy, path) => {
  const rel = relative(policy.root ?? root, path)
  return rel && !rel.startsWith('..') ? rel : path
}
const resolveBlend = (policy, path, { write = false } = {}) => {
  if (extname(path).toLowerCase() !== '.blend') throw new ToolError('Expected a .blend path: ' + path)
  return policy.resolvePath(path, { write })
}
const requireFile = async (path, display) => {
  const info = await stat(path).catch(() => null)
  if (!info?.isFile()) throw new ToolError('File not found: ' + display)
}
const previewOptions = args => ({
  engine: args.preview_engine ?? 'eevee', multi_angle: args.multi_angle === true,
  resolution: args.preview_resolution ? [args.preview_resolution, args.preview_resolution] : args.multi_angle ? [320, 320] : [512, 512],
  samples: 16, auto_frame: true, format: 'png', timeout_ms: 300_000,
})
const driverFailure = (result, hint) => ({ isError: true, content: [jsonPart({ ...result, ok: false, hint: result.hint ?? hint })] })
async function runBlender(env, policy, { blendFile, request, signal, timeoutMs }) {
  const blender = findBlenderCommand(env)
  if (!blender) throw new ToolError('Blender was not found.', 'Install Blender 3.6 or newer, or set BLENDER_PATH to its executable.')
  const dir = await mkdtemp(join(tmpdir(), 'gwb-blender-'))
  try {
    const out = join(dir, 'out')
    const driver = join(dir, 'gwb_driver.py')
    const requestPath = join(dir, 'request.json')
    await mkdir(out)
    await writeFile(driver, driverSource)
    await writeFile(requestPath, JSON.stringify(request))
    const args = [
      ...blender.slice(1), '--background', '--factory-startup', '--disable-autoexec', '--offline-mode',
      ...(blendFile ? [blendFile] : []), '--python-exit-code', '1', '--python', driver, '--', requestPath, out,
    ]
    const handle = await runProcess(blender[0], args, { cwd: dir, env: policy.childEnv(), timeoutMs, signal, maxOutputBytes: 256 * 1024 })
    if (handle.error) throw spawnFailure(handle.error, blender[0])
    if (handle.aborted) throw new ToolError('Blender was cancelled.')
    if (handle.timedOut) throw new ToolError(`Blender timed out after ${timeoutMs} ms.`, 'Lower the resolution or samples, or raise timeout_ms.')
    let result
    try {
      result = JSON.parse(await readFile(join(out, 'result.json'), 'utf8'))
    } catch {
      throw new ToolError(`Blender exited (code ${handle.exitCode ?? handle.signal}) without a result.`,
        'The scene may be corrupt or Blender crashed; see stderr.', { crashed: true, stderr: handle.stderr.text.slice(-4000), stdout: handle.stdout.text.slice(-4000) })
    }
    const images = []
    for (const image of result.images ?? []) images.push({ ...image, data: await readFile(join(out, basename(image.file))) })
    return { result, images }
  } finally {
    await removeDir(dir)
  }
}
// Renders a saved .blend, retrying once on a crash with a CPU / Workbench fallback.
async function renderBlend(env, policy, blendFile, options, ctx) {
  const attempt = opts => runBlender(env, policy, { blendFile, request: { action: 'render', ...opts }, signal: ctx.signal, timeoutMs: opts.timeout_ms })
  let run
  let fallback
  try {
    run = await attempt(options)
  } catch (error) {
    if (!error.details?.crashed || options.engine === 'workbench' || (options.engine === 'cycles' && options.device === 'cpu')) throw error
    fallback = options.engine === 'cycles' ? { device: 'cpu' } : { engine: 'workbench' }
    run = await attempt({ ...options, ...fallback })
  }
  if (!run.result.ok) throw new ToolError(run.result.error, 'Check the scene and render settings.', run.result)
  if (!run.images.length) throw new ToolError('Blender did not produce an image.')
  const parts = []
  for (const [index, image] of run.images.entries()) {
    const mimeType = image.file.endsWith('.png') ? 'image/png' : 'image/jpeg'
    let path
    if (options.output) {
      path = run.images.length === 1 ? options.output : options.output.replace(/(\.[^.]+)$/, `-${index + 1}$1`)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, image.data)
    }
    parts.push({ type: 'image', mimeType, data: image.data, ...(path ? { path } : {}), label: image.label })
  }
  const { images: _images, ok: _ok, ...meta } = run.result
  return {
    parts,
    meta: { ...meta, images: run.images.map(image => ({ label: image.label, width: image.width, height: image.height })), ...(fallback ? { crash_fallback: fallback } : {}) },
  }
}
// A failed preview should not hide a successful edit.
async function withPreview(env, root, policy, saved, args, ctx, value) {
  if (!args.render_preview) return { isError: false, content: [jsonPart({ ok: true, ...value })] }
  try {
    const { parts, meta } = await renderBlend(env, policy, saved, previewOptions(args), ctx)
    return { isError: false, content: [jsonPart({ ok: true, ...value, preview: meta }), ...parts] }
  } catch (error) {
    return { isError: false, content: [jsonPart({ ok: true, ...value, preview_error: error.message })] }
  }
}
export function createBlenderTools({ root = process.cwd(), env = process.env } = {}) {
  const policyOf = policyResolver(root, env)
  let probed
  const inspect = defineTool({
    name: 'blender_inspect', category: 'blender',
    description: 'Inspect a .blend file headlessly: Blender version, scene settings, frame range, objects (transforms, world bounds, ' +
      'mesh counts, modifiers, materials), cameras, lights, and available render engines and exporters.',
    parameters: { type: 'object', properties: {
      blend_file: { type: 'string', minLength: 1, description: 'Workspace path of a .blend file.' },
      max_objects: { type: 'integer', minimum: 1, maximum: 2000, default: 200 },
      timeout_ms: { type: 'integer', minimum: 5000, maximum: 1_800_000, default: 120_000 },
    }, required: ['blend_file'], additionalProperties: false },
    readOnly: true, destructive: false, gate: 'blender_read',
    describeCall: args => 'Inspect ' + args.blend_file,
    async execute({ blend_file: file, max_objects: max = 200, timeout_ms: timeoutMs = 120_000 }, ctx) {
      const policy = policyOf(ctx)
      const blend = resolveBlend(policy, file)
      await requireFile(blend, file)
      const { result } = await runBlender(env, policy, { blendFile: blend, request: { action: 'inspect', max_objects: max }, signal: ctx.signal, timeoutMs })
      return result.ok ? { isError: false, content: [jsonPart(result)] } : driverFailure(result, 'The file may not be a valid .blend.')
    },
  })
  const editScene = defineTool({
    name: 'blender_edit_scene', category: 'blender',
    description: `Create or edit a .blend scene declaratively and save it atomically. ops run in order; each is an object with "op":
- clear_scene {}
- add_primitive {type: cube|uv_sphere|ico_sphere|cylinder|cone|torus|plane|monkey|text|empty, name, size, radius, depth, minor_radius, text, location, rotation_deg, scale, material}
- transform_object {name, location, rotation_deg, scale}
- delete_object {name}
- set_material {object, material, base_color ([r,g,b] linear or "#rrggbb"), metallic, roughness, ior, alpha, transmission, emission_color, emission_strength, specular, coat, coat_roughness, sheen, subsurface}
- add_modifier {object, type: SUBSURF|BEVEL|ARRAY|SOLIDIFY|MIRROR|BOOLEAN, name, settings: {levels, width, segments, count, relative_offset_displace, thickness, use_axis, operation, object, ...}}
- setup_lighting {preset: three_point|studio|sun, lights: [{type: POINT|SUN|SPOT|AREA, name, location, look_at, rotation_deg, energy, color, size}], world_color, world_strength, replace}
- setup_camera {name, location, look_at ([x,y,z] or object name), lens, auto_frame, azimuth_deg, elevation_deg, margin}
create_new starts from an empty scene (no default cube, camera or light). Set render_preview to get an image back.`,
    parameters: { type: 'object', properties: {
      blend_file: { type: 'string', minLength: 1, description: 'Workspace path of a .blend file.' },
      create_new: { type: 'boolean', default: false },
      save_path: { type: 'string', minLength: 1, description: 'Where to save; defaults to blend_file.' },
      ops: { type: 'array', maxItems: 500, default: [], items: { type: 'object', properties: { op: { enum: opNames.slice() } }, required: ['op'] } },
      render_preview: { type: 'boolean', default: false, description: 'Render a preview image after the change.' },
      multi_angle: { type: 'boolean', default: false, description: 'Preview as a 2x2 Front/Right/Top/Perspective contact sheet.' },
      preview_engine: { enum: ['eevee', 'workbench', 'cycles'], default: 'eevee' },
      preview_resolution: { type: 'integer', minimum: 64, maximum: 2048 },
      timeout_ms: { type: 'integer', minimum: 5000, maximum: 1_800_000, default: 180_000 },
    }, additionalProperties: false },
    readOnly: false, destructive: true, gate: 'blender_edit',
    describeCall: args => `${args.create_new ? 'Create' : 'Edit'} ${args.save_path ?? args.blend_file} (${args.ops?.length ?? 0} ops)`,
    async execute(args, ctx) {
      const { blend_file: file, create_new: fresh = false, save_path: savePath, ops = [], timeout_ms: timeoutMs = 180_000 } = args
      const policy = policyOf(ctx)
      if (!fresh && !file) throw new ToolError('Pass blend_file, or create_new: true with save_path.')
      const targetPath = savePath ?? file
      if (!targetPath) throw new ToolError('create_new needs save_path (or blend_file) to know where to save.')
      const source = fresh ? null : resolveBlend(policy, file)
      if (source) await requireFile(source, file)
      const target = resolveBlend(policy, targetPath, { write: true })
      await mkdir(dirname(target), { recursive: true })
      const { result } = await runBlender(env, policy, {
        blendFile: source, request: { action: 'edit', create_new: fresh, ops, save_path: target }, signal: ctx.signal, timeoutMs,
      })
      if (!result.ok) return driverFailure(result, 'Fix the failing op (see op_index); the file was not saved.')
      const { ok: _ok, ...value } = result
      return withPreview(env, root, policy, target, args, ctx, { ...value, saved: shown(root, policy, target) })
    },
  })
  const executePython = defineTool({
    name: 'blender_execute_python', category: 'blender',
    description: 'Run Python (bpy) inside headless Blender on blend_file or a fresh factory scene. Helpers: clear_scene(), ' +
      'set_principled(material_or_name, base_color=..., roughness=..., ...), get_material(name), ' +
      'frame_camera(camera=None, objects=None, azimuth_deg=-45, elevation_deg=25, margin=1.15), look_at(obj, target), ' +
      'Vector, Matrix, Euler, math. Assign a JSON-friendly value to `result` to return it. Use save_path to persist changes.',
    parameters: { type: 'object', properties: {
      code: { type: 'string', minLength: 1, maxLength: 512 * 1024 },
      blend_file: { type: 'string', minLength: 1, description: 'Workspace path of a .blend file.' },
      save_path: { type: 'string', minLength: 1, description: 'Workspace path of a .blend file.' },
      render_preview: { type: 'boolean', default: false, description: 'Render a preview image after the change.' },
      multi_angle: { type: 'boolean', default: false, description: 'Preview as a 2x2 Front/Right/Top/Perspective contact sheet.' },
      preview_engine: { enum: ['eevee', 'workbench', 'cycles'], default: 'eevee' },
      preview_resolution: { type: 'integer', minimum: 64, maximum: 2048 },
      timeout_ms: { type: 'integer', minimum: 5000, maximum: 1_800_000, default: 180_000 },
    }, required: ['code'], additionalProperties: false },
    readOnly: false, destructive: true, gate: 'blender_script',
    describeCall: args => `Run Blender Python (${args.code.split('\n').length} lines)` + (args.save_path ? ' and save ' + args.save_path : ''),
    async execute(args, ctx) {
      const { code, blend_file: file, save_path: savePath, timeout_ms: timeoutMs = 180_000 } = args
      const policy = policyOf(ctx)
      const source = file ? resolveBlend(policy, file) : null
      if (source) await requireFile(source, file)
      const target = savePath ? resolveBlend(policy, savePath, { write: true }) : null
      if (target) await mkdir(dirname(target), { recursive: true })
      const scratch = !target && args.render_preview ? await mkdtemp(join(tmpdir(), 'gwb-blender-preview-')) : null
      try {
        const saveTo = target ?? (scratch && join(scratch, 'preview.blend'))
        const { result } = await runBlender(env, policy, {
          blendFile: source, request: { action: 'python', code, save_path: saveTo }, signal: ctx.signal, timeoutMs,
        })
        if (!result.ok) return driverFailure(result, 'Fix the error at the reported line of your script and retry.')
        const { ok: _ok, ...value } = result
        if (target) value.saved = shown(root, policy, target)
        return await withPreview(env, root, policy, saveTo, args, ctx, value)
      } finally {
        if (scratch) await removeDir(scratch)
      }
    },
  })
  const renderTool = defineTool({
    name: 'blender_render', category: 'blender',
    description: 'Render a .blend headlessly and return the image. engine: eevee (default), cycles (GPU when available, else CPU), ' +
      'or workbench. auto_frame adds a camera framing all objects; multi_angle returns a 2x2 Front/Right/Top/Perspective contact sheet. ' +
      'Unlit scenes get a temporary preview light. Nothing is saved to the .blend.',
    parameters: { type: 'object', properties: {
      blend_file: { type: 'string', minLength: 1, description: 'Workspace path of a .blend file.' },
      engine: { enum: ['eevee', 'cycles', 'workbench'], default: 'eevee' },
      device: { enum: ['auto', 'gpu', 'cpu'], default: 'auto' },
      resolution: { type: 'array', items: { type: 'integer', minimum: 16, maximum: 8192 }, minItems: 2, maxItems: 2 },
      samples: { type: 'integer', minimum: 1, maximum: 8192 },
      time_limit: { type: 'number', minimum: 0, maximum: 3600, description: 'Cycles time limit in seconds.' },
      frame: { type: 'integer', minimum: -1048574, maximum: 1048574 },
      camera: { type: 'string', minLength: 1 },
      auto_frame: { type: 'boolean', default: false },
      multi_angle: { type: 'boolean', default: false },
      format: { enum: ['png', 'jpeg'], default: 'png' },
      output_path: { type: 'string', minLength: 1, description: 'Optional workspace path to also save the image.' },
      timeout_ms: { type: 'integer', minimum: 5000, maximum: 1_800_000, default: 600_000 },
    }, required: ['blend_file'], additionalProperties: false },
    readOnly: false, destructive: false, gate: 'blender_render',
    describeCall: args => `Render ${args.blend_file} with ${args.engine ?? 'eevee'}${args.multi_angle ? ' (4 views)' : ''}`,
    async execute(args, ctx) {
      const policy = policyOf(ctx)
      const blend = resolveBlend(policy, args.blend_file)
      await requireFile(blend, args.blend_file)
      const format = args.format ?? 'png'
      let output
      if (args.output_path) {
        const ext = extname(args.output_path).toLowerCase()
        if (!(format === 'png' ? ['.png'] : ['.jpg', '.jpeg']).includes(ext)) {
          throw new ToolError(`output_path must end in ${format === 'png' ? '.png' : '.jpg'} for format ${format}.`)
        }
        output = policy.resolvePath(args.output_path, { write: true })
      }
      const multi = args.multi_angle === true
      const { parts, meta } = await renderBlend(env, policy, blend, {
        engine: args.engine ?? 'eevee', device: args.device ?? 'auto', resolution: args.resolution ?? (multi ? [384, 384] : [640, 480]),
        samples: args.samples, time_limit: args.time_limit, frame: args.frame, camera: args.camera, auto_frame: args.auto_frame === true,
        multi_angle: multi, format, output, timeout_ms: args.timeout_ms ?? 600_000,
      }, ctx)
      const saved = parts.filter(part => part.path).map(part => shown(root, policy, part.path))
      return { isError: false, content: [jsonPart({ ok: true, ...meta, ...(saved.length ? { saved } : {}) }), ...parts] }
    },
  })
  const exportTool = defineTool({
    name: 'blender_export', category: 'blender',
    description: 'Export a .blend to glb, gltf, obj, fbx, stl, ply or usd (modifiers applied). Optionally limit to named objects ' +
      'and attach the exported file (up to 8 MiB).',
    parameters: { type: 'object', properties: {
      blend_file: { type: 'string', minLength: 1, description: 'Workspace path of a .blend file.' },
      format: { enum: exportNames.slice() },
      output_path: { type: 'string', minLength: 1, description: 'Defaults to the .blend path with the format extension.' },
      objects: { type: 'array', items: { type: 'string', minLength: 1 }, maxItems: 1000 },
      attach_file: { type: 'boolean', default: false },
      timeout_ms: { type: 'integer', minimum: 5000, maximum: 1_800_000, default: 300_000 },
    }, required: ['blend_file', 'format'], additionalProperties: false },
    readOnly: false, destructive: false, gate: 'blender_edit',
    describeCall: args => `Export ${args.blend_file} to ${args.output_path ?? args.format}`,
    async execute({ blend_file: file, format, output_path: outputPath, objects, attach_file: attach = false, timeout_ms: timeoutMs = 300_000 }, ctx) {
      const policy = policyOf(ctx)
      const blend = resolveBlend(policy, file)
      await requireFile(blend, file)
      const requested = outputPath ?? file.replace(/\.blend$/i, exportFormats[format][0])
      if (!exportFormats[format].includes(extname(requested).toLowerCase())) {
        throw new ToolError(`output_path must end in ${exportFormats[format].join(' or ')} for format ${format}.`)
      }
      const output = policy.resolvePath(requested, { write: true })
      await mkdir(dirname(output), { recursive: true })
      const { result } = await runBlender(env, policy, {
        blendFile: blend, request: { action: 'export', format, output, objects: objects ?? null }, signal: ctx.signal, timeoutMs,
      })
      if (!result.ok) return driverFailure(result, 'Check the format and object names.')
      const info = await stat(output).catch(() => null)
      if (!info?.isFile() || info.size === 0) throw new ToolError('Exporter produced no data at ' + requested)
      const { ok: _ok, output: _output, ...value } = result
      const content = [jsonPart({ ok: true, ...value, file: shown(root, policy, output), size: info.size, mimeType: mimeFor(output) })]
      if (attach) {
        if (info.size > maxFileBytes) content[0].value.attach_skipped = `File exceeds ${maxFileBytes} bytes.`
        else content.push(await attachFile(output))
      }
      return { isError: false, content }
    },
  })
  return {
    tools: [inspect, editScene, executePython, renderTool, exportTool],
    async probe() {
      if (probed) return probed
      const command = findBlenderCommand(env)
      if (!command) return { available: false, reason: 'Blender was not found. Install it or set BLENDER_PATH.' }
      try {
        const { result } = await runBlender(env, policyOf(), { request: { action: 'probe' }, timeoutMs: 120_000 })
        probed = { available: result.ok === true, command, ...result }
      } catch (error) {
        probed = { available: false, command, reason: error.message }
      }
      return probed
    },
  }
}
// ---------------------------------------------------------------------------
// Python driver: run as `blender ... --python gwb_driver.py -- request.json out_dir`.
const driverSource = String.raw`
import bpy, contextlib, io, json, math, os, re, sys, traceback
from mathutils import Euler, Matrix, Vector
RENDERABLE = {'MESH', 'CURVE', 'SURFACE', 'META', 'FONT', 'CURVES', 'POINTCLOUD', 'VOLUME', 'GPENCIL', 'GREASEPENCIL'}
DEVICE_TYPES = ('OPTIX', 'CUDA', 'HIP', 'ONEAPI', 'METAL')
PRINCIPLED = {
    'base_color': ('Base Color',), 'color': ('Base Color',), 'metallic': ('Metallic',), 'roughness': ('Roughness',), 'ior': ('IOR',), 'alpha': ('Alpha',),
    'transmission': ('Transmission Weight', 'Transmission'), 'emission_color': ('Emission Color', 'Emission'), 'emission_strength': ('Emission Strength',),
    'specular': ('Specular IOR Level', 'Specular'), 'coat': ('Coat Weight', 'Clearcoat'), 'coat_roughness': ('Coat Roughness', 'Clearcoat Roughness'),
    'sheen': ('Sheen Weight', 'Sheen'), 'subsurface': ('Subsurface Weight', 'Subsurface'),
}
COLOR_KEYS = {'base_color', 'color', 'emission_color'}
MODIFIERS = {'SUBSURF', 'BEVEL', 'ARRAY', 'SOLIDIFY', 'MIRROR', 'BOOLEAN'}
VIEWS = [('Front', -90.0, 0.0), ('Right', 0.0, 0.0), ('Top', -90.0, 89.9), ('Perspective', -45.0, 30.0)]
class UserError(Exception):
    def __init__(self, message, **extra):
        super().__init__(message); self.extra = extra
def clean(value):
    if isinstance(value, float): return round(value, 5) if math.isfinite(value) else None
    if isinstance(value, dict): return {str(k): clean(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)): return [clean(v) for v in value]
    if isinstance(value, (str, int, bool)) or value is None: return value
    if hasattr(value, '__len__') and hasattr(value, '__getitem__'):
        try: return [clean(v) for v in value]
        except Exception: pass
    return str(value)
def vec3(value, field, default=None):
    if value is None: return default
    if isinstance(value, (int, float)): return Vector((value, value, value))
    if isinstance(value, (list, tuple)) and len(value) == 3 and all(isinstance(v, (int, float)) for v in value): return Vector(value)
    raise UserError(field + ' must be [x, y, z]')
def color(value, field='color'):
    if isinstance(value, str):
        match = re.fullmatch(r'#?([0-9a-fA-F]{6})', value)
        if not match: raise UserError(field + ' must be "#rrggbb" or [r, g, b]')
        channels = [int(match.group(1)[i:i + 2], 16) / 255.0 for i in (0, 2, 4)]
        return tuple(c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in channels) + (1.0,)
    if isinstance(value, (list, tuple)) and len(value) in (3, 4) and all(isinstance(v, (int, float)) for v in value):
        return tuple(value) + ((1.0,) if len(value) == 3 else ())
    raise UserError(field + ' must be "#rrggbb" or [r, g, b]')
def obj_named(name, field='name'):
    if not isinstance(name, str): raise UserError(field + ' must be an object name')
    obj = bpy.data.objects.get(name)
    if obj is None: raise UserError('Object %r not found' % name, available_objects=sorted(o.name for o in bpy.context.scene.objects)[:40])
    return obj
def look_at(obj, target):
    target = target.matrix_world.translation if hasattr(target, 'matrix_world') else Vector(target)
    direction = target - (obj.matrix_world.translation if obj.parent else obj.location)
    if direction.length < 1e-9: return
    obj.rotation_mode = 'XYZ'; obj.rotation_euler = direction.to_track_quat('-Z', 'Y').to_euler()
def clear_scene():
    for obj in list(bpy.context.scene.objects): bpy.data.objects.remove(obj, do_unlink=True)
    for collection in (bpy.data.meshes, bpy.data.cameras, bpy.data.lights, bpy.data.curves):
        for block in list(collection):
            if block.users == 0: collection.remove(block)

# ---- materials
def get_material(name):
    return bpy.data.materials.get(name) or bpy.data.materials.new(name)
def node_tree(owner):
    if owner.node_tree is None: owner.use_nodes = True  # Blender < 5 creates the node tree only on demand.
    return owner.node_tree
def linked_node(tree, node_type, new_node, output_type, new_output):
    nodes = tree.nodes
    node = next((n for n in nodes if n.type == node_type), None)
    if node is None:
        node = nodes.new(new_node)
        output = next((n for n in nodes if n.type == output_type), None) or nodes.new(new_output)
        tree.links.new(node.outputs[0], output.inputs[0])
    return node
def set_principled(mat, **settings):
    if isinstance(mat, str): mat = get_material(mat)
    bsdf = linked_node(node_tree(mat), 'BSDF_PRINCIPLED', 'ShaderNodeBsdfPrincipled', 'OUTPUT_MATERIAL', 'ShaderNodeOutputMaterial')
    for key, value in settings.items():
        if key not in PRINCIPLED: raise UserError('Unknown material setting %r' % key, allowed=sorted(PRINCIPLED))
        socket = next((s for n in PRINCIPLED[key] for s in bsdf.inputs if s.name == n or s.identifier == n), None)
        if socket is None: continue
        if key in COLOR_KEYS:
            rgba = color(value, key); socket.default_value = rgba if len(socket.default_value) == 4 else rgba[:3]
            if key != 'emission_color': mat.diffuse_color = rgba
        else:
            if not isinstance(value, (int, float)): raise UserError(key + ' must be a number')
            socket.default_value = value
            if key == 'alpha' and value < 1 and hasattr(mat, 'blend_method'):
                try: mat.blend_method = 'BLEND'
                except Exception: pass
    return mat
def assign_material(obj, mat, slot=0):
    if obj.data is None or not hasattr(obj.data, 'materials'):
        raise UserError('Object %r (%s) cannot hold materials' % (obj.name, obj.type))
    mats = obj.data.materials
    while len(mats) <= slot: mats.append(None)
    mats[slot] = mat
def material_from(spec, default_name):
    if isinstance(spec, str): return get_material(spec)
    if isinstance(spec, dict):
        spec = dict(spec)
        return set_principled(get_material(spec.pop('name', default_name)), **spec)
    raise UserError('material must be a name or an object of settings')

# ---- bounds, camera, lights
def orbit(azimuth_deg, elevation_deg, distance):
    az, el = math.radians(azimuth_deg), math.radians(elevation_deg)
    return Vector((math.cos(el) * math.cos(az), math.cos(el) * math.sin(az), math.sin(el))) * distance
def world_bounds(objects=None):
    scene = bpy.context.scene; bpy.context.view_layer.update(); depsgraph = bpy.context.evaluated_depsgraph_get()
    if objects is None: objects = [o for o in scene.objects if o.type in RENDERABLE and not o.hide_render]
    points = []
    for obj in objects:
        if obj.type not in RENDERABLE: continue
        evaluated = obj.evaluated_get(depsgraph)
        points.extend(evaluated.matrix_world @ Vector(corner) for corner in evaluated.bound_box)
    if not points: return None
    return Vector([min(p[i] for p in points) for i in range(3)]), Vector([max(p[i] for p in points) for i in range(3)])
def scene_sphere(objects=None):
    bounds = world_bounds(objects)
    if bounds is None: return Vector((0, 0, 0)), 1.0
    lo, hi = bounds
    return (lo + hi) / 2, max((hi - lo).length / 2, 1e-3)
def ensure_camera(name='Camera'):
    obj = bpy.data.objects.get(name)
    if obj is None or obj.type != 'CAMERA':
        obj = bpy.data.objects.new(name, bpy.data.cameras.new(name))
        bpy.context.scene.collection.objects.link(obj)
    return obj
def frame_camera(camera=None, objects=None, azimuth_deg=-45.0, elevation_deg=25.0, margin=1.15):
    scene = bpy.context.scene
    if isinstance(camera, str): camera = ensure_camera(camera)
    camera = camera or scene.camera or ensure_camera()
    if isinstance(objects, (list, tuple)): objects = [obj_named(o, 'objects') if isinstance(o, str) else o for o in objects]
    center, radius = scene_sphere(objects)
    data, render = camera.data, scene.render
    w, h = render.resolution_x * render.pixel_aspect_x, render.resolution_y * render.pixel_aspect_y
    narrow = 2 * math.atan(math.tan(data.angle / 2) * min(w, h) / max(w, h))
    distance = radius * margin / math.sin(narrow / 2)
    camera.location = center + orbit(azimuth_deg, max(-89.9, min(89.9, elevation_deg)), distance); look_at(camera, center)
    data.clip_start = max(0.001, min(0.1, distance * 0.01)); data.clip_end = max(data.clip_end, distance + radius * 4)
    scene.camera = camera
    return camera
def ensure_world():
    scene = bpy.context.scene
    if scene.world is None: scene.world = bpy.data.worlds.new('World')
    world = scene.world; bg = linked_node(node_tree(world), 'BACKGROUND', 'ShaderNodeBackground', 'OUTPUT_WORLD', 'ShaderNodeOutputWorld')
    return world, bg
def set_world(color_value=None, strength=None):
    world, bg = ensure_world()
    if color_value is not None:
        rgba = color(color_value, 'world_color'); bg.inputs['Color'].default_value = rgba; world.color = rgba[:3]
    if strength is not None: bg.inputs['Strength'].default_value = strength
def scene_is_dark():
    scene = bpy.context.scene
    if any(o.type == 'LIGHT' and not o.hide_render for o in scene.objects): return False
    world = scene.world
    if world is None: return True
    if world.node_tree is not None:
        bg = next((n for n in world.node_tree.nodes if n.type == 'BACKGROUND'), None)
        if bg is not None:
            if bg.inputs['Color'].is_linked: return False
            c = bg.inputs['Color'].default_value
            return max(c[0], c[1], c[2]) * bg.inputs['Strength'].default_value < 0.2
    return max(world.color) < 0.2
def add_light(kind, name, location=None, energy=None, color_value=None, size=None, look=None, rotation=None):
    kind = (kind or 'POINT').upper()
    if kind not in ('POINT', 'SUN', 'SPOT', 'AREA'): raise UserError('Light type must be POINT, SUN, SPOT or AREA')
    data = bpy.data.lights.new(name, kind); obj = bpy.data.objects.new(name, data)
    bpy.context.scene.collection.objects.link(obj)
    obj.location = location if location is not None else Vector((4, -4, 5))
    if energy is not None: data.energy = energy
    elif kind == 'SUN': data.energy = 3.0
    if color_value is not None: data.color = color(color_value, 'color')[:3]
    if size is not None:
        if kind == 'AREA': data.size = size
        elif kind == 'SUN': data.angle = math.radians(size)
        else: data.shadow_soft_size = size
    if rotation is not None: obj.rotation_euler = Euler([math.radians(v) for v in rotation])
    else: look_at(obj, look if look is not None else Vector((0, 0, 0)))
    return obj
def rig_light(name, kind, center, radius, azimuth, elevation, distance_factor, power, size_factor):
    distance = radius * distance_factor
    energy = power if kind == 'SUN' else power * distance * distance
    return add_light(kind, name, center + orbit(azimuth, elevation, distance), energy, None, radius * size_factor, center)

# ---- operations
def take(op, allowed):
    unknown = sorted(set(op) - set(allowed) - {'op'})
    if unknown: raise UserError('Unknown field(s) %s' % ', '.join(unknown), allowed=sorted(allowed))
def euler_deg(value, field):
    return Euler([math.radians(v) for v in vec3(value, field)])
def apply_transform(obj, op):
    if 'location' in op: obj.location = vec3(op['location'], 'location')
    if 'rotation_deg' in op: obj.rotation_mode = 'XYZ'; obj.rotation_euler = euler_deg(op['rotation_deg'], 'rotation_deg')
    if 'scale' in op: obj.scale = vec3(op['scale'], 'scale')
def op_add_primitive(op):
    take(op, {'type', 'name', 'size', 'radius', 'depth', 'minor_radius', 'segments', 'rings', 'subdivisions', 'vertices',
              'text', 'extrude', 'location', 'rotation_deg', 'scale', 'material'})
    kind, size, radius, depth = op.get('type'), op.get('size', 2.0), op.get('radius', 1.0), op.get('depth', 2.0)
    mesh = bpy.ops.mesh
    makers = {
        'cube': lambda: mesh.primitive_cube_add(size=size), 'plane': lambda: mesh.primitive_plane_add(size=size), 'monkey': lambda: mesh.primitive_monkey_add(size=size),
        'uv_sphere': lambda: mesh.primitive_uv_sphere_add(radius=radius, segments=op.get('segments', 32), ring_count=op.get('rings', 16)),
        'ico_sphere': lambda: mesh.primitive_ico_sphere_add(radius=radius, subdivisions=op.get('subdivisions', 3)),
        'cylinder': lambda: mesh.primitive_cylinder_add(radius=radius, depth=depth, vertices=op.get('vertices', 32)),
        'cone': lambda: mesh.primitive_cone_add(radius1=radius, radius2=0.0, depth=depth, vertices=op.get('vertices', 32)),
        'torus': lambda: mesh.primitive_torus_add(major_radius=radius, minor_radius=op.get('minor_radius', 0.25)), 'text': lambda: bpy.ops.object.text_add(),
        'empty': lambda: bpy.ops.object.empty_add(type='PLAIN_AXES'),
    }
    if kind not in makers: raise UserError('Unknown primitive type %r' % kind, allowed=sorted(makers))
    makers[kind]()
    obj = bpy.context.active_object
    if kind == 'text':
        obj.data.body = str(op.get('text', 'Text')); obj.data.extrude = op.get('extrude', 0.05); obj.data.size = op.get('size', 1.0)
    if op.get('name'):
        obj.name = op['name']
        if obj.data is not None: obj.data.name = op['name']
    apply_transform(obj, op)
    if 'material' in op: assign_material(obj, material_from(op['material'], obj.name + '_mat'))
    return {'object': obj.name}
def op_transform_object(op):
    take(op, {'name', 'location', 'rotation_deg', 'scale'})
    obj = obj_named(op.get('name')); apply_transform(obj, op)
    return {'object': obj.name}
def op_delete_object(op):
    take(op, {'name'}); bpy.data.objects.remove(obj_named(op.get('name')), do_unlink=True)
    return {'deleted': op['name']}
def op_set_material(op):
    take(op, set(PRINCIPLED) | {'object', 'material', 'slot'})
    obj = obj_named(op.get('object'), 'object')
    mat = set_principled(get_material(op.get('material') or obj.name + '_mat'), **{k: v for k, v in op.items() if k in PRINCIPLED})
    assign_material(obj, mat, op.get('slot', 0))
    return {'object': obj.name, 'material': mat.name}
def op_add_modifier(op):
    take(op, {'object', 'type', 'name', 'settings'})
    obj = obj_named(op.get('object'), 'object'); kind = str(op.get('type', '')).upper()
    if kind not in MODIFIERS: raise UserError('Unknown modifier type %r' % op.get('type'), allowed=sorted(MODIFIERS))
    if obj.type != 'MESH': raise UserError('Modifiers need a mesh object; %r is %s' % (obj.name, obj.type))
    mod = obj.modifiers.new(op.get('name') or kind.title(), kind)
    settings = op.get('settings') or {}
    if not isinstance(settings, dict): raise UserError('settings must be an object')
    if kind == 'SUBSURF' and 'levels' in settings and 'render_levels' not in settings: settings = dict(settings, render_levels=settings['levels'])
    for key, value in settings.items():
        if key in ('object', 'mirror_object', 'offset_object'): value = obj_named(value, 'settings.' + key)
        elif isinstance(value, list): value = tuple(value)
        if not hasattr(mod, key):
            obj.modifiers.remove(mod); raise UserError('%s modifier has no setting %r' % (kind, key))
        try: setattr(mod, key, value)
        except (TypeError, ValueError, AttributeError) as error:
            obj.modifiers.remove(mod); raise UserError('settings.%s: %s' % (key, error))
    return {'object': obj.name, 'modifier': mod.name}
PRESETS = {
    'three_point': ([('Key Light', 'AREA', -50, 35, 4, 40, 1.5), ('Fill Light', 'AREA', -140, 20, 4, 15, 2), ('Rim Light', 'AREA', 110, 45, 4, 30, 1)], [0.05, 0.05, 0.05], 1.0),
    'studio': ([('Studio Key', 'AREA', -70, 55, 4, 35, 3), ('Studio Left', 'AREA', 180, 15, 4, 12, 2.5), ('Studio Right', 'AREA', 0, 15, 4, 12, 2.5)], [0.6, 0.6, 0.6], 0.4),
    'sun': ([('Sun', 'SUN', -45, 50, 4, 3.0, 0.5)], [0.45, 0.55, 0.7], 0.6),
}
def op_setup_lighting(op):
    take(op, {'preset', 'lights', 'world_color', 'world_strength', 'replace'})
    preset = op.get('preset')
    if preset not in (None, 'three_point', 'studio', 'sun'): raise UserError('Unknown lighting preset %r' % preset, allowed=['three_point', 'studio', 'sun'])
    if op.get('replace', preset is not None):
        for obj in [o for o in bpy.context.scene.objects if o.type == 'LIGHT']: bpy.data.objects.remove(obj, do_unlink=True)
    center, radius = scene_sphere(); added = []
    if preset:
        specs, world_color, world_strength = PRESETS[preset]
        added += [rig_light(name, kind, center, radius, *rest) for name, kind, *rest in specs]
        set_world(op.get('world_color', world_color), op.get('world_strength', world_strength))
    elif 'world_color' in op or 'world_strength' in op: set_world(op.get('world_color'), op.get('world_strength'))
    for index, spec in enumerate(op.get('lights') or []):
        if not isinstance(spec, dict): raise UserError('lights[%d] must be an object' % index)
        take(spec, {'type', 'name', 'location', 'look_at', 'rotation_deg', 'energy', 'color', 'size'})
        target = spec.get('look_at')
        target = obj_named(target, 'look_at') if isinstance(target, str) else vec3(target, 'look_at', center)
        added.append(add_light(spec.get('type'), spec.get('name') or 'Light', vec3(spec.get('location'), 'location'),
                               spec.get('energy'), spec.get('color'), spec.get('size'), target, spec.get('rotation_deg')))
    return {'lights': [o.name for o in added]}
def op_setup_camera(op):
    take(op, {'name', 'location', 'look_at', 'rotation_deg', 'lens', 'auto_frame', 'azimuth_deg', 'elevation_deg', 'margin', 'objects'})
    camera = ensure_camera(op.get('name') or 'Camera')
    if 'lens' in op: camera.data.lens = op['lens']
    if op.get('auto_frame') or 'location' not in op:
        frame_camera(camera, op.get('objects'), op.get('azimuth_deg', -45.0), op.get('elevation_deg', 25.0), op.get('margin', 1.15))
    else:
        camera.location = vec3(op['location'], 'location')
        if 'rotation_deg' in op: camera.rotation_euler = euler_deg(op['rotation_deg'], 'rotation_deg')
        else:
            target = op.get('look_at', [0, 0, 0])
            look_at(camera, obj_named(target, 'look_at') if isinstance(target, str) else vec3(target, 'look_at'))
    bpy.context.scene.camera = camera
    return {'camera': camera.name, 'location': list(camera.location)}
def op_clear_scene(op):
    take(op, set()); clear_scene(); return {}
OPS = {
    'clear_scene': op_clear_scene, 'add_primitive': op_add_primitive, 'transform_object': op_transform_object, 'delete_object': op_delete_object,
    'set_material': op_set_material, 'add_modifier': op_add_modifier, 'setup_lighting': op_setup_lighting, 'setup_camera': op_setup_camera,
}
def save(path):
    bpy.context.preferences.filepaths.save_version = 0
    temp = path + '.gwb-tmp.blend'
    bpy.ops.wm.save_as_mainfile(filepath=temp, check_existing=False)
    os.replace(temp, path)
def scene_objects():
    return [{'name': o.name, 'type': o.type} for o in bpy.context.scene.objects][:200]

# ---- actions
def engines():
    try: bpy.context.scene.render.engine = '__gwb_invalid__'
    except TypeError as error: return re.findall(r"'([A-Z0-9_]+)'", str(error).split('not found in', 1)[-1])
    return []
def exporters():
    found = ['gltf' if 'gltf' in dir(bpy.ops.export_scene) else None, 'fbx' if 'fbx' in dir(bpy.ops.export_scene) else None]
    found += [name[:-7] for name in dir(bpy.ops.wm) if name.endswith('_export')]
    found += ['legacy_' + name for name in dir(bpy.ops.export_mesh)]
    return sorted(set(f for f in found if f))
def gpu_device_types(prefs):
    for kind in DEVICE_TYPES:
        try: prefs.compute_device_type = kind
        except TypeError: continue
        if hasattr(prefs, 'refresh_devices'): prefs.refresh_devices()
        else: prefs.get_devices()
        yield kind
def action_probe(req, out):
    try:
        import numpy
        has_numpy = numpy.__version__
    except Exception: has_numpy = None
    gpus = []
    try:
        prefs = bpy.context.preferences.addons['cycles'].preferences
        for _ in gpu_device_types(prefs): gpus += [{'type': d.type, 'name': d.name} for d in prefs.devices if d.type != 'CPU']
    except Exception: pass
    return {'version': bpy.app.version_string, 'version_tuple': list(bpy.app.version), 'engines': engines(), 'exporters': exporters(), 'numpy': has_numpy, 'gpu_devices': gpus}
def action_inspect(req, out):
    scene = bpy.context.scene; depsgraph = bpy.context.evaluated_depsgraph_get(); objects = []
    limit = req.get('max_objects', 200)
    for obj in list(scene.objects)[:limit]:
        item = {'name': obj.name, 'type': obj.type, 'parent': obj.parent.name if obj.parent else None, 'location': list(obj.location),
                'rotation_euler': list(obj.rotation_euler), 'scale': list(obj.scale), 'dimensions': list(obj.dimensions), 'hide_render': obj.hide_render}
        if obj.type in RENDERABLE:
            bounds = world_bounds([obj])
            if bounds: item['world_bbox'] = {'min': list(bounds[0]), 'max': list(bounds[1])}
        if obj.type == 'MESH':
            mesh = obj.evaluated_get(depsgraph).data
            item['mesh'] = {'vertices': len(obj.data.vertices), 'faces': len(obj.data.polygons), 'evaluated_vertices': len(mesh.vertices), 'evaluated_faces': len(mesh.polygons)}
        if obj.modifiers: item['modifiers'] = [{'name': m.name, 'type': m.type} for m in obj.modifiers]
        if obj.material_slots: item['materials'] = [slot.material.name if slot.material else None for slot in obj.material_slots]
        objects.append(item)
    cameras = [{'name': o.name, 'lens': o.data.lens, 'type': o.data.type, 'active': scene.camera == o} for o in scene.objects if o.type == 'CAMERA']
    lights = [{'name': o.name, 'type': o.data.type, 'energy': o.data.energy, 'color': list(o.data.color)} for o in scene.objects if o.type == 'LIGHT']
    materials = []
    for mat in bpy.data.materials:
        entry = {'name': mat.name, 'users': mat.users}
        if mat.node_tree is not None:
            bsdf = next((n for n in mat.node_tree.nodes if n.type == 'BSDF_PRINCIPLED'), None)
            if bsdf is not None:
                entry['base_color'] = list(bsdf.inputs['Base Color'].default_value)
                entry['metallic'] = bsdf.inputs['Metallic'].default_value; entry['roughness'] = bsdf.inputs['Roughness'].default_value
        materials.append(entry)
    render = scene.render
    return {
        'version': bpy.app.version_string, 'file': bpy.data.filepath,
        'scene': {'name': scene.name, 'frame_start': scene.frame_start, 'frame_end': scene.frame_end,
                  'frame_current': scene.frame_current, 'fps': render.fps, 'engine': render.engine,
                  'resolution': [render.resolution_x, render.resolution_y, render.resolution_percentage],
                  'camera': scene.camera.name if scene.camera else None, 'unit_system': scene.unit_settings.system},
        'object_count': len(scene.objects), 'objects': objects, 'truncated': len(scene.objects) > limit,
        'cameras': cameras, 'lights': lights, 'materials': materials, 'engines': engines(), 'exporters': exporters(),
    }
def action_edit(req, out):
    if req.get('create_new'): clear_scene()
    applied = []
    for index, op in enumerate(req.get('ops') or []):
        name = op.get('op')
        try: applied.append(dict(op=name, **OPS[name](dict(op))))
        except UserError as error: raise UserError('ops[%d] (%s): %s' % (index, name, error), op_index=index, **error.extra)
        except Exception as error: raise UserError('ops[%d] (%s): %s: %s' % (index, name, type(error).__name__, error), op_index=index)
    save(req['save_path'])
    scene = bpy.context.scene
    return {'applied': applied, 'objects': scene_objects(), 'camera': scene.camera.name if scene.camera else None}
def action_python(req, out):
    code = req['code']; lines = code.splitlines()
    try: compiled = compile(code, '<user_code>', 'exec')
    except SyntaxError as error:
        raise UserError('SyntaxError: %s (line %s)' % (error.msg, error.lineno), line=error.lineno,
                        source=(lines[error.lineno - 1].strip() if error.lineno and error.lineno <= len(lines) else None))
    namespace = {'__name__': '__gwb_user__', 'bpy': bpy, 'math': math, 'Vector': Vector, 'Matrix': Matrix, 'Euler': Euler,
                 'clear_scene': clear_scene, 'set_principled': set_principled, 'get_material': get_material,
                 'frame_camera': frame_camera, 'look_at': look_at, 'OUTPUT_DIR': out}
    buffer = io.StringIO(); failure = None
    with contextlib.redirect_stdout(buffer), contextlib.redirect_stderr(buffer):
        try: exec(compiled, namespace)
        except BaseException as error:
            frames = [f for f in traceback.extract_tb(error.__traceback__) if f.filename == '<user_code>']
            failure = {'error': '%s: %s' % (type(error).__name__, error), 'line': frames[-1].lineno if frames else None,
                       'traceback': ['line %d: %s' % (f.lineno, lines[f.lineno - 1].strip() if f.lineno <= len(lines) else '') for f in frames]}
    stdout = buffer.getvalue()
    if len(stdout) > 65536: stdout = '...[truncated]\n' + stdout[-65536:]
    if failure: raise UserError(failure['error'], line=failure['line'], traceback=failure['traceback'], stdout=stdout)
    result = {'stdout': stdout, 'result': clean(namespace.get('result'))}
    if req.get('save_path'): save(req['save_path'])
    result['objects'] = scene_objects()
    return result
def configure_engine(scene, req):
    engine = req.get('engine', 'eevee')
    if engine == 'eevee':
        for name in ('BLENDER_EEVEE_NEXT', 'BLENDER_EEVEE'):
            try: scene.render.engine = name; break
            except TypeError: continue
        if req.get('samples'): scene.eevee.taa_render_samples = req['samples']
        return {'engine': scene.render.engine}
    if engine == 'workbench':
        scene.render.engine = 'BLENDER_WORKBENCH'
        return {'engine': 'BLENDER_WORKBENCH'}
    scene.render.engine = 'CYCLES'; scene.cycles.samples = req.get('samples') or 64
    if req.get('time_limit'): scene.cycles.time_limit = req['time_limit']
    used = 'CPU'
    if req.get('device', 'auto') != 'cpu':
        try:
            prefs = bpy.context.preferences.addons['cycles'].preferences
            for kind in gpu_device_types(prefs):
                if any(d.type != 'CPU' for d in prefs.devices):
                    for d in prefs.devices: d.use = d.type != 'CPU'
                    used = kind; break
        except Exception: used = 'CPU'
    scene.cycles.device = 'GPU' if used != 'CPU' else 'CPU'
    return {'engine': 'CYCLES', 'device': used}
def render_still(scene, path, info):
    scene.render.filepath = path
    try: bpy.ops.render.render(write_still=True)
    except RuntimeError as error:
        if scene.render.engine == 'CYCLES' and scene.cycles.device == 'GPU':
            scene.cycles.device = 'CPU'; info['device'] = 'CPU'; info['fallback'] = 'GPU render failed (%s); used CPU' % error
        elif scene.render.engine != 'BLENDER_WORKBENCH':
            info['fallback'] = '%s render failed (%s); used Workbench' % (scene.render.engine, error)
            scene.render.engine = 'BLENDER_WORKBENCH'; info['engine'] = 'BLENDER_WORKBENCH'
        else: raise
        bpy.ops.render.render(write_still=True)
    if not os.path.isfile(path) or os.path.getsize(path) == 0: raise UserError('Blender did not write the image')
def contact_sheet(paths, out, ext, file_format):
    import numpy
    tiles = []
    for path in paths:
        image = bpy.data.images.load(path); w, h = image.size
        pixels = numpy.empty(w * h * 4, dtype=numpy.float32); image.pixels.foreach_get(pixels)
        tiles.append(pixels.reshape(h, w, 4)); bpy.data.images.remove(image)
    h, w = tiles[0].shape[:2]; gap = max(2, w // 128)
    sheet = numpy.ones((h * 2 + gap, w * 2 + gap, 4), dtype=numpy.float32)
    # Blender rows run bottom-up, so the first two views go on the upper half.
    sheet[h + gap:, :w] = tiles[0]; sheet[h + gap:, w + gap:] = tiles[1]; sheet[:h, :w] = tiles[2]; sheet[:h, w + gap:] = tiles[3]
    image = bpy.data.images.new('gwb_contact_sheet', sheet.shape[1], sheet.shape[0], alpha=True)
    image.pixels.foreach_set(sheet.ravel()); image.filepath_raw = os.path.join(out, 'contact_sheet' + ext); image.file_format = file_format; image.save()
    return {'file': 'contact_sheet' + ext, 'label': 'Front | Right / Top | Perspective', 'width': sheet.shape[1], 'height': sheet.shape[0]}
def action_render(req, out):
    scene = bpy.context.scene
    if req.get('frame') is not None: scene.frame_set(req['frame'])
    info = configure_engine(scene, req); render = scene.render; w, h = req.get('resolution') or [640, 480]
    render.resolution_x, render.resolution_y, render.resolution_percentage = w, h, 100
    render.use_compositing = render.use_sequencer = render.use_multiview = False
    png = req.get('format', 'png') == 'png'; ext, file_format = ('.png', 'PNG') if png else ('.jpg', 'JPEG')
    render.image_settings.file_format = file_format; render.image_settings.color_mode = 'RGBA' if png else 'RGB'
    if req.get('camera'):
        camera = obj_named(req['camera'], 'camera')
        if camera.type != 'CAMERA': raise UserError('%r is not a camera' % camera.name)
        scene.camera = camera
    if scene_is_dark():
        center, radius = scene_sphere(); rig_light('GWB Preview Sun', 'SUN', center, radius, -45, 50, 4, 3.0, 0.5)
        set_world([0.5, 0.5, 0.5], 0.5); info['added_preview_light'] = True
    multi = req.get('multi_angle')
    if multi or req.get('auto_frame') or scene.camera is None:
        camera = ensure_camera('GWB Preview Camera'); info['auto_framed'] = True
    views = VIEWS if multi else [None]; paths = []
    for index, view in enumerate(views):
        if view is not None: frame_camera(camera, None, view[1], view[2])
        elif info.get('auto_framed'): frame_camera(camera)
        path = os.path.join(out, 'view_%d%s' % (index, ext))
        render_still(scene, path, info); paths.append(path)
    info['camera'] = scene.camera.name; info['resolution'] = [w, h]
    labels = [v[0] for v in VIEWS] if multi else [scene.camera.name]
    if multi:
        try: info['images'] = [contact_sheet(paths, out, ext, file_format)]; return info
        except ImportError: info['note'] = 'numpy unavailable; returning separate views'
    info['images'] = [{'file': os.path.basename(p), 'label': labels[i], 'width': w, 'height': h} for i, p in enumerate(paths)]
    return info
def action_export(req, out):
    fmt, path = req['format'], req['output']; names = req.get('objects'); selected = bool(names)
    if selected:
        for obj in bpy.context.view_layer.objects: obj.select_set(False)
        for name in names: obj_named(name, 'objects').select_set(True)
    if fmt in ('glb', 'gltf'):
        if 'gltf' not in dir(bpy.ops.export_scene):
            import addon_utils; addon_utils.enable('io_scene_gltf2', default_set=False)
        bpy.ops.export_scene.gltf(filepath=path, export_format='GLB' if fmt == 'glb' else 'GLTF_SEPARATE', use_selection=selected, export_apply=True)
    elif fmt == 'fbx':
        if 'fbx' not in dir(bpy.ops.export_scene):
            import addon_utils; addon_utils.enable('io_scene_fbx', default_set=False)
        bpy.ops.export_scene.fbx(filepath=path, use_selection=selected, use_mesh_modifiers=True)
    elif fmt == 'usd': bpy.ops.wm.usd_export(filepath=path, selected_objects_only=selected)
    elif fmt + '_export' in dir(bpy.ops.wm): getattr(bpy.ops.wm, fmt + '_export')(filepath=path, export_selected_objects=selected, apply_modifiers=True)
    elif fmt == 'obj': bpy.ops.export_scene.obj(filepath=path, use_selection=selected, use_mesh_modifiers=True)
    else: getattr(bpy.ops.export_mesh, fmt)(filepath=path, use_selection=selected, use_mesh_modifiers=True)
    if not os.path.isfile(path) or os.path.getsize(path) == 0: raise UserError('Exporter produced no file')
    return {'format': fmt, 'output': path, 'exported_objects': names or [o.name for o in bpy.context.scene.objects if o.type in RENDERABLE]}
ACTIONS = {'probe': action_probe, 'inspect': action_inspect, 'edit': action_edit, 'python': action_python, 'render': action_render, 'export': action_export}
def main():
    argv = sys.argv[sys.argv.index('--') + 1:]
    with open(argv[0], encoding='utf-8') as handle: req = json.load(handle)
    out = argv[1]
    try: result = dict(ok=True, **ACTIONS[req['action']](req, out))
    except UserError as error: result = dict(error.extra, ok=False, error=str(error))
    except Exception as error:
        result = {'ok': False, 'error': '%s: %s' % (type(error).__name__, error), 'traceback': traceback.format_exc()[-4000:]}
    result['blender_version'] = bpy.app.version_string
    with open(os.path.join(out, 'result.json'), 'w', encoding='utf-8') as handle: json.dump(clean(result), handle)
main()
`
