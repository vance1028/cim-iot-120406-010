// 旧款设备 20 字节小端帧的编解码，与 bench/device.mjs 的协议保持一致。
export const FRAME_SIZE = 20
export const LEGACY_REQUEST = { read: 1, write: 2, observe: 3, restart: 4 }
export const LEGACY_REPLY_ACCEPT = 0x81
export const LEGACY_REPLY_REJECT = 0xff

export function checksum(frame) {
  let total = 0
  for (const byte of frame.subarray(0, FRAME_SIZE - 2)) total = (total + byte) & 0xffff
  return total
}

export function encodeLegacyRequest({ operation, id, tick = 0, values = [0, 0, 0, 0] }) {
  const frame = Buffer.alloc(FRAME_SIZE)
  frame[0] = 0x54
  frame[1] = LEGACY_REQUEST[operation]
  frame.writeUInt16LE(id, 2)
  frame.writeUInt16LE(tick, 4)
  for (const [index, value] of values.entries()) frame.writeInt16LE(value, 8 + index * 2)
  frame.writeUInt16LE(checksum(frame), 18)
  return frame
}

export function decodeLegacyReply(frame) {
  if (frame.length !== FRAME_SIZE || frame[0] !== 0x54) return null
  if (frame.readUInt16LE(18) !== checksum(frame)) return null
  const code = frame[1]
  return {
    ok: code === LEGACY_REPLY_ACCEPT,
    rejected: code === LEGACY_REPLY_REJECT,
    id: frame.readUInt16LE(2),
    tick: frame.readUInt16LE(4),
    boot: frame.readUInt16LE(6),
    values: Array.from({ length: 4 }, (_, index) => frame.readInt16LE(8 + index * 2)),
    sequence: frame.readUInt16LE(16),
  }
}
