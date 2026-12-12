/**
 * Assemble the OCR assets the app self-hosts:
 *   - doc_ori.onnx (PP-LCNet_x1_0_doc_ori, 6.47 MB) for 0/90/180/270 orientation correction
 *   - small_det.onnx, small_rec.onnx, small_dict.txt (PP-OCRv6 small) for Web OCR
 *   - ort-wasm-simd-threaded.{mjs,wasm} (ONNX Runtime Web WASM backend)
 *
 * `vite.config.ts` strips `public/ocr/` out of Android APK builds, so only Web
 * deployments host these files.
 */
import { copyFileSync, mkdirSync, existsSync, statSync, readdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'

const ROOT = resolve(import.meta.dirname, '..')
const OUT = join(ROOT, 'public', 'ocr')

const SOURCE = 'https://www.modelscope.cn/models/'

const DOC_ORI_MODEL = {
  repo: 'PaddlePaddle/PP-LCNet_x1_0_doc_ori_onnx',
  revision: 'b9f9da3832be9c12fa769a59c7b72dbd77de7daf',
  file: 'inference.onnx',
  out: 'doc_ori.onnx',
}

const TIERS = {
  small: {
    det: { repo: 'PaddlePaddle/PP-OCRv6_small_det_onnx', revision: '37b02eded8dbca659f8ee5d51f822ea1ebd9bcba', file: 'inference.onnx', out: 'small_det.onnx' },
    rec: { repo: 'PaddlePaddle/PP-OCRv6_small_rec_onnx', revision: 'ba215b1cc49d9ed4459d161b96778e8643fe0c1f', file: 'inference.onnx', out: 'small_rec.onnx' },
    dict: 'small_dict.txt',
  },
}

const ORT_FILES = ['ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm']

function human(bytes) {
  return (bytes / 1024 / 1024).toFixed(2) + ' MB'
}

function assertOnnx(buf, label) {
  if (buf.length < 512 * 1024 || buf[0] !== 0x08) {
    const head = [...buf.subarray(0, 4)].map((b) => b.toString(16).padStart(2, '0')).join(' ')
    throw new Error(
      label + ' is not an ONNX model (starts ' + (head || 'empty') + ', ' + buf.length + ' bytes)'
      + ' — delete it and rerun to re-download, do not ship it',
    )
  }
}

function assertWasm(buf, label) {
  const magic = buf.subarray(0, 4).toString('latin1')
  if (magic !== '\0asm') {
    throw new Error(label + ' is not a WebAssembly module (starts ' + JSON.stringify(magic) + ')')
  }
}

async function fetchBytes(url) {
  try {
    const res = await fetch(url)
    if (!res.ok) throw new Error('fetch failed ' + res.status + ' for ' + url)
    return Buffer.from(await res.arrayBuffer())
  } catch (error) {
    if (process.platform !== 'win32') throw error
    return execFileSync('curl.exe', ['-L', '--fail', '--silent', '--show-error', url], { maxBuffer: 128 * 1024 * 1024 })
  }
}

async function download(url, dest, check) {
  const buf = await fetchBytes(url)
  check(buf, url)
  writeFileSync(dest, buf)
  return buf.length
}

function extractDict(yamlText) {
  const lines = yamlText.split(/\r?\n/)
  const start = lines.findIndex((line) => line.trim() === 'character_dict:')
  if (start < 0) throw new Error('the recognition config has no character_dict')
  const chars = []
  for (let i = start + 1; i < lines.length; i++) {
    const match = /^  - (.*)$/.exec(lines[i])
    if (!match) break
    let char = match[1]
    if (char.length >= 2 && char.startsWith("'") && char.endsWith("'")) {
      char = char.slice(1, -1).replace(/''/g, "'")
    } else if (char.length >= 2 && char.startsWith('"') && char.endsWith('"')) {
      char = JSON.parse(char)
    }
    chars.push(char)
  }
  if (chars.length < 1000) {
    throw new Error('the recognition config read as only ' + chars.length + ' characters')
  }
  return ['', ...chars, ' '].join('\n')
}

async function main() {
  if (!existsSync(join(ROOT, 'node_modules', 'onnxruntime-web'))) {
    throw new Error('onnxruntime-web is not installed — run `npm install` first')
  }

  rmSync(OUT, { recursive: true, force: true })
  mkdirSync(OUT, { recursive: true })

  let total = 0
  let copied = 0

  const oriUrl = SOURCE + DOC_ORI_MODEL.repo + '/resolve/' + DOC_ORI_MODEL.revision + '/' + DOC_ORI_MODEL.file
  const oriDest = join(OUT, DOC_ORI_MODEL.out)
  const oriSize = await download(oriUrl, oriDest, assertOnnx)
  total += oriSize
  copied++
  process.stdout.write(DOC_ORI_MODEL.out + ': ' + DOC_ORI_MODEL.repo + ' (' + human(oriSize) + ')\n')

  for (const [, files] of Object.entries(TIERS)) {
    for (const model of [files.det, files.rec]) {
      const url = SOURCE + model.repo + '/resolve/' + model.revision + '/' + model.file
      const dest = join(OUT, model.out)
      const size = await download(url, dest, assertOnnx)
      total += size
      copied++
      process.stdout.write(model.out + ': ' + model.repo + ' (' + human(size) + ')\n')
    }

    const configUrl = SOURCE + files.rec.repo + '/resolve/' + files.rec.revision + '/inference.yml'
    const configText = (await fetchBytes(configUrl)).toString('utf8')
    const dict = extractDict(configText)
    const dictPath = join(OUT, files.dict)
    writeFileSync(dictPath, dict)
    total += statSync(dictPath).size
    copied++
    process.stdout.write(files.dict + ': ' + (dict.split('\n').length - 1) + ' characters\n')
  }

  for (const name of ORT_FILES) {
    const src = join(ROOT, 'node_modules', 'onnxruntime-web', 'dist', name)
    if (!existsSync(src)) throw new Error('missing ONNX Runtime asset: ' + name)
    const dest = join(OUT, name)
    copyFileSync(src, dest)
    const size = statSync(dest).size
    if (name.endsWith('.wasm')) assertWasm(readFileSync(dest), name)
    total += size
    copied++
    process.stdout.write(name + ': copied from onnxruntime-web (' + human(size) + ')\n')
  }

  process.stdout.write(
    'ocr assets: ' + copied + ' files, ' + readdirSync(OUT).length + ' in public/ocr/, '
    + human(total) + ' total\n',
  )
}

main().catch((error) => {
  process.stderr.write('ocr asset sync failed: ' + error.message + '\n')
  process.exit(1)
})
