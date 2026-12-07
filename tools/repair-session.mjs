#!/usr/bin/env node
/**
 * 离线修复一个坏掉的会话日志（`session.v4.jsonl.zstd`）。
 *
 * 只做一件事：把 `surfaceOp: replace` 事件上的 `sourceEventSeqs` 重新算对。
 * 有些旧版滚动实现写进去的是嵌套数组（`[[9,12]]`）或乱序表，DSH 读会话时
 * 校验不通过（`sourceEventSeqs must densely contain non-negative safe integers`），
 * 整个会话直接打不开——插件根本轮不到加载，只能离线改文件。
 *
 * 用法：
 *   node tools/repair-session.mjs <session.v4.jsonl.zstd 路径> [--dry-run]
 *
 * 修复前会写一份 `<文件>.bak`；每次改写都打印 diff 摘要。
 */
import { constants } from 'node:zlib'
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { pathToFileURL } from 'node:url'

const ZSTD_MAGIC = 0xFD2FB528
const CHECKSUM = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }

/** 扫描拼接式 zstd 容器里的每个完整 frame。 */
function scanFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) throw new Error(`incomplete frame at ${offset}`)
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error(`bad frame magic at ${offset}`)
    const descriptor = buffer[offset + 4]
    const singleSegment = (descriptor & 0x20) !== 0
    const dictFlag = descriptor & 0x03
    const contentSizeFlag = descriptor >> 6
    const checksum = (descriptor & 0x04) !== 0
    offset += 5
    /* Single_Segment 为 0 时有 1 字节 Window_Descriptor；为 1 时没有，FCS 至少 1 字节。 */
    offset += singleSegment ? 0 : 1
    offset += [singleSegment ? 1 : 0, 2, 4, 8][contentSizeFlag]
    offset += [0, 1, 2, 4][dictFlag]
    for (;;) {
      if (buffer.length - offset < 3) throw new Error(`incomplete block header at ${offset}`)
      const header = buffer[offset] | (buffer[offset + 1] << 8) | (buffer[offset + 2] << 16)
      offset += 3
      const last = (header & 0x01) !== 0
      const type = (header >> 1) & 0x03
      const size = header >>> 3
      offset += type === 1 ? 1 : size
      if (offset > buffer.length) throw new Error(`incomplete block at ${offset}`)
      if (last) break
    }
    if (checksum) offset += 4
    frames.push([start, offset])
  }
  return frames
}

/** 把整份日志解成明文行。 */
export function readLines(path) {
  const buffer = readFileSync(path)
  const frames = scanFrames(buffer)
  let text = ''
  for (const [start, end] of frames) text += zstdDecompressSync(buffer.subarray(start, end)).toString('utf8')
  return text.split('\n').filter(Boolean)
}

/** 把明文行写回：第一帧只放 header，其余每帧一批事件。 */
function writeLines(path, lines, batch = 64) {
  const frames = []
  frames.push(zstdCompressSync(Buffer.from(`${lines[0]}\n`, 'utf8'), CHECKSUM))
  for (let index = 1; index < lines.length; index += batch) {
    const chunk = lines.slice(index, index + batch).map(line => `${line}\n`).join('')
    frames.push(zstdCompressSync(Buffer.from(chunk, 'utf8'), CHECKSUM))
  }
  writeFileSync(path, Buffer.concat(frames))
}

/** sourceEventSeqs 是否满足 DSH 的校验（元素是更早的非负整数、无重复）。 */
function isValidSources(event, shadowed) {
  const raw = event.sourceEventSeqs
  if (!Array.isArray(raw) || raw.length === 0) return false
  if (!raw.every(seq => Number.isSafeInteger(seq) && seq >= 0 && seq < event.seq)) return false
  if (new Set(raw).size !== raw.length) return false
  const set = new Set(raw)
  return shadowed.every(seq => set.has(seq))
}

/**
 * 重放表面，把每个 replace 的 sourceEventSeqs 修正成「实际被遮蔽的节点」。
 * 返回改写条数与改动明细。
 */
export function repair(lines, dryRun) {
  const header = JSON.parse(lines[0])
  /** 表面节点序号。 */
  const nodes = []
  let fixed = 0
  const changes = []
  const out = [lines[0]]
  for (const line of lines.slice(1)) {
    let event
    try { event = JSON.parse(line) } catch { out.push(line); continue }
    const op = event.surfaceOp
    if (op === 'append') {
      nodes.push(event.seq)
      out.push(line)
      continue
    }
    if (op?.op === 'replace') {
      const startIdx = nodes.indexOf(op.startSeq)
      const endIdx = nodes.indexOf(op.endSeq)
      if (startIdx >= 0 && endIdx >= startIdx) {
        const shadowed = nodes.slice(startIdx, endIdx + 1).slice().sort((a, b) => a - b)
        if (!isValidSources(event, shadowed)) {
          changes.push({ seq: event.seq, from: event.sourceEventSeqs, to: shadowed })
          event.sourceEventSeqs = shadowed
          fixed += 1
          out.push(JSON.stringify(event))
          nodes.splice(startIdx, endIdx - startIdx + 1, event.seq)
          continue
        }
        nodes.splice(startIdx, endIdx - startIdx + 1, event.seq)
      }
      out.push(line)
      continue
    }
    out.push(line)
  }
  return { header, lines: out, fixed, changes, dryRun }
}
/**
 * 命令行入口。
 * @param argv - 参数表，第一项是会话日志路径，可带 `--dry-run`。
 */
export function main(argv) {
  const [path, flag] = argv
  if (path === undefined) {
    console.error('用法: node tools/repair-session.mjs <session.v4.jsonl.zstd 路径> [--dry-run]')
    process.exit(2)
  }
  const dryRun = flag === '--dry-run'
  const lines = readLines(path)
  const result = repair(lines, dryRun)
  console.log(`文件: ${path}`)
  console.log(`行数: ${lines.length}（header + ${lines.length - 1} 条事件）`)
  console.log(`需要修: ${result.fixed}`)
  for (const change of result.changes.slice(0, 10)) {
    console.log(`  seq ${change.seq}: ${JSON.stringify(change.from)} -> ${JSON.stringify(change.to)}`)
  }
  if (result.fixed > 0 && !dryRun) {
    copyFileSync(path, `${path}.bak`)
    writeLines(path, result.lines)
    console.log(`已写入（原文件备份为 ${path}.bak）`)
  } else if (result.fixed === 0) {
    console.log('没有发现需要修的 sourceEventSeqs')
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main(process.argv.slice(2))
