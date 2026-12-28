// Run only in a disposable Node process. Force short reads against real files.
import assert from "node:assert/strict"
import fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"

const { openSync, readSync, closeSync, readFileSync } = fs

const images = process.env.IMAGES.split("|")

const active = new Set()

const buffers = new Set()

let eof = 0

let opened = 0

fs.readFileSync = (file, ...args) => {
  if (images.includes(String(file))) console.error("AssertionError: whole image read")
  assert(!images.includes(String(file)), "whole image read")

  return readFileSync(file, ...args)
}

fs.openSync = (file, ...args) => {
  if (!images.includes(String(file))) return openSync(file, ...args)

  if (process.env.FAIL === "open") throw Error("open failed")
  const fd = openSync(file, ...args)
  active.add(fd)
  opened++

  return fd
}

fs.readSync = (fd, buffer, offset, length, position) => {
  if (!active.has(fd)) return readSync(fd, buffer, offset, length, position)
  buffers.add(buffer)
  assert(buffer.length <= 256 * 1024 && length <= buffer.length)

  if (process.env.FAIL === "read") throw Error("read failed")
  const n = readSync(fd, buffer, offset, Math.min(length, 8191), position)

  if (!n) eof++

  return n
}

fs.closeSync = (fd) => {
  closeSync(fd)
  active.delete(fd)
}

syncBuiltinESMExports()

process.on("exit", () => {
  if (active.size) console.error("AssertionError: unclosed image")
  assert.equal(active.size, 0)

  if (process.env.FAIL) return
  assert.equal(opened, images.length)
  assert.equal(eof, opened)
  assert.equal(buffers.size, 1)
})
