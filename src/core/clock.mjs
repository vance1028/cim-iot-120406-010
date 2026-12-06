// 班始秒数与设备 tick（16 位回绕）之间的换算。
// 设备 tick = (班始秒 + clockOffset) mod 65536，现场可用独立时钟校对误差。
export function shiftToTick(shiftSecond, clockOffset) {
  return ((shiftSecond + clockOffset) % 65536 + 65536) % 65536
}

// 把设备 tick 还原成班始秒。16 位回绕存在歧义，因此用已知的班始时刻作锚点，
// 选择回绕距离最短的解；采样时刻还需结合 tickMatchesShift 的误差容忍再确认。
export function tickToShift(tick, shiftSecondHint, clockOffset) {
  const base = (((tick - clockOffset) % 65536) + 65536) % 65536
  const hintMod = shiftSecondHint % 65536
  // 以锚点所在模圈为基准求最短回绕差；跨回绕点时自动落到相邻模圈。
  const cycles = Math.floor(shiftSecondHint / 65536)
  let delta = (base - hintMod + 65536) % 65536
  if (delta > 32768) delta -= 65536
  // 16 位 tick 跨 boot 周期仍有歧义，调用方须保证锚点与采样处于同一运行周期。
  return cycles * 65536 + hintMod + delta
}

// 设备时钟误差容忍：差值落在 ±clockErrorSeconds 内即视为同一采样时刻。
export function tickMatchesShift(device, tick, shiftSecond) {
  const expected = shiftToTick(shiftSecond, device.clockOffset)
  const diff = Math.min((tick - expected + 65536) % 65536, (expected - tick + 65536) % 65536)
  return diff <= device.clockErrorSeconds
}
