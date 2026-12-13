/**
 * Manifest self-check: what the DSH plugin manager reads to list this bundle,
 * show its icon/title/description, resolve its 使用说明 document, and decide
 * whether it is installed and removable.
 *
 * Run: ELECTRON_RUN_AS_NODE=1 "<DSH exe>" tools/test-manifest.mjs
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pkgDir = dirname(here)
const profileDir = process.env.DSH_PROFILE_DIR ?? join(process.env.USERPROFILE ?? '', '.dsh', 'profiles', 'desktop')

let pass = 0
const failures = []
function check(name, condition, detail = '') {
  if (condition) {
    pass += 1
    console.log(`  ok   ${name}${detail === '' ? '' : ` — ${detail}`}`)
  } else {
    failures.push(name)
    console.log(`  FAIL ${name}${detail === '' ? '' : ` — ${detail}`}`)
  }
}

console.log('manifest')
const manifest = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))
check('name is a package name', /^[a-z0-9][a-z0-9._-]*$/.test(manifest.name), manifest.name)
check('version is semver', /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(manifest.version), manifest.version)
check('description present', typeof manifest.description === 'string' && manifest.description.trim() !== '')
check('declares a bundle patch', typeof manifest.dsh?.bundle?.patch === 'string' && existsSync(join(pkgDir, manifest.dsh.bundle.patch)))
check('declares a web client', manifest.dsh?.client?.platform === 'web')

console.log('exports resolve from the profile')
const req = createRequire(join(profileDir, 'package.json'))
for (const subpath of ['.', './client', './icon', './locale/en.json', './locale/zh.json', './package.json']) {
  const specifier = subpath === '.' ? manifest.name : `${manifest.name}/${subpath.slice(2)}`
  try {
    const resolved = req.resolve(specifier)
    check(`exports ${subpath}`, existsSync(resolved), resolved.replace(pkgDir, '.'))
  } catch (error) {
    check(`exports ${subpath}`, false, `${error.code ?? error.message}`)
  }
}

console.log('locale meta (title / description / detail)')
for (const language of ['en', 'zh']) {
  const file = join(pkgDir, 'locale', `${language}.json`)
  check(`${language}.json exists`, existsSync(file))
  let parsed
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    check(`${language}.json parses`, false, error.message)
    continue
  }
  check(`${language}.json parses`, true)
  check(`${language} meta.title`, typeof parsed.meta?.title === 'string' && parsed.meta.title.trim() !== '')
  check(`${language} meta.description`, typeof parsed.meta?.description === 'string' && parsed.meta.description.trim() !== '')
  const detail = parsed.meta?.detail
  check(`${language} meta.detail is a relative markdown path`,
    typeof detail === 'string' && !isAbsolute(detail) && !detail.includes('\\') && /\.(md|markdown)$/i.test(detail), String(detail))
  if (typeof detail === 'string') {
    const target = join(pkgDir, detail)
    check(`${language} detail document exists`, existsSync(target), detail)
    check(`${language} detail document is not empty`, existsSync(target) && statSync(target).size > 200, existsSync(target) ? `${statSync(target).size}B` : '')
  }
}

console.log('icon')
const icon = manifest.icon
check('icon declared', typeof icon === 'string', String(icon))
if (typeof icon === 'string') {
  const target = join(pkgDir, icon)
  check('icon is relative and inside the package', !isAbsolute(icon) && !relative(pkgDir, target).startsWith(`..${sep}`))
  check('icon exists', existsSync(target))
  check('icon under 256 KiB', existsSync(target) && statSync(target).size <= 256 * 1024, existsSync(target) ? `${statSync(target).size}B` : '')
  check('icon type supported', /\.(svg|png|jpe?g|webp)$/i.test(icon))
}

console.log('profile install record (source / installed / removable)')
let profile
try {
  profile = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
  check('profile package.json parses', true)
} catch (error) {
  check('profile package.json parses', false, error.message)
}
if (profile !== undefined) {
  const recorded = profile.dependencies?.[manifest.name]
  check('profile records the dependency', typeof recorded === 'string', String(recorded))
  const local = /^(link|file):/i.test(String(recorded))
  // 两种装法都合法：开发期本地 link，或从 GitHub/npm 装的远端 spec（git+https://…、github:…、npm:…）
  const remote = /^(github:|npm:|git\+|git@|https?:\/\/|ssh:\/\/)/i.test(String(recorded))
  check('recorded spec is a local link or a remote spec', local || remote, String(recorded))
  const linkPath = join(profileDir, 'node_modules', manifest.name)
  check('node_modules entry exists', existsSync(linkPath))
  if (existsSync(linkPath) && local) {
    check('node_modules entry points at this package', realpathSync(linkPath) === realpathSync(pkgDir), realpathSync(linkPath))
  }
  // 插件被手动关掉时 bundle 会从 bundles 里移除——那是合法状态（依赖还在，插件页一键就能启用），
  // 所以这里只提示，不算失败。
  const selected = Array.isArray(profile.dsh?.profile?.bundles) && profile.dsh.profile.bundles.includes(manifest.name)
  if (selected) check('profile selects the bundle', true)
  else console.log('  --  profile 没选这个 bundle（插件当前是关闭状态，合法；装上后在「插件」页启用即可）')
}

console.log('')
console.log(`${pass} ok, ${failures.length} failed`)
if (failures.length > 0) {
  console.log('failed:', failures.join('; '))
  process.exitCode = 1
}
