// P0-4：麦克风音量（0–200% 滑块值）→ dB 增益的唯一定义处（渲染层）。
//
// 为什么不再用 0–2 的线性倍率：
//   * 线性倍率在小音量区分辨率极差（50% = −6 dB、20% = −14 dB），听感却是 dB 域的；
//   * 旧实现 `clamp(v, -1, 1)` 是**硬削波**：+6 dB 以上峰值直接被切平，产生刺耳
//     失真而不是「变响」。
// 现在 0–200% → −20 dB…+6 dB（100% = 0 dB 单位增益，200% = +6 dB）；主进程侧
// 再按 MIC_GAIN_MIN_DB/MAX_DB 二次 clamp，并做软限幅（见 nativeVoice.ts）。

/** 增益下限：-20 dB（约 0.1×） */
export const MIC_GAIN_MIN_DB = -20
/** 增益上限：+12 dB（约 4×，200% 滑块只到 +6 dB，留编程/测试余量） */
export const MIC_GAIN_MAX_DB = 12

export function clampGainDb(db: number): number {
  if (!Number.isFinite(db)) return 0
  return Math.min(MIC_GAIN_MAX_DB, Math.max(MIC_GAIN_MIN_DB, db))
}

/** 音量滑块百分比（0–200，100 = 原始电平）→ dB；0 返回下限而非 -Infinity。 */
export function micVolumeToDb(percent: number): number {
  if (!Number.isFinite(percent) || percent <= 0) return MIC_GAIN_MIN_DB
  return clampGainDb(20 * Math.log10(percent / 100))
}
