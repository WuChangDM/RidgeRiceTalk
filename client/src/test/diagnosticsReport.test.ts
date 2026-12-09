import { describe, expect, it } from 'vitest'
import {
  formatCandidateLine,
  formatEasyTierFailureReport,
  formatNativeAudioFailureReport,
  nativeAudioFailureDetailLines,
} from '../renderer/lib/diagnosticsReport'

/**
 * task-151 单测：诊断原因展示文案 / 复制文本 / 导出内容必须含失败字段
 * （模块名、候选路径、错误原文、是否 exists、resourcesPath、版本）。
 */
describe('诊断原因文案（task-151）', () => {
  const candidates = [
    { path: 'C:/app/resources/audio-processor/index.node', exists: false },
    { path: 'C:/app/dist-electron/main/audio-processor/index.node', exists: true },
  ]

  it('候选路径标记存在/不存在', () => {
    expect(formatCandidateLine(candidates[0])).toBe('[不存在] C:/app/resources/audio-processor/index.node')
    expect(formatCandidateLine(candidates[1])).toBe('[存在] C:/app/dist-electron/main/audio-processor/index.node')
  })

  it('原生音频复制文本包含全部失败字段', () => {
    const text = formatNativeAudioFailureReport({
      reason: '原生降噪模块未编译（.node 文件不存在），使用浏览器内置处理',
      appVersion: '1.10.0',
      resolvedPath: null,
      resourcesPath: 'C:/app/resources',
      dirname: 'C:/app/dist-electron/main',
      logFile: 'C:/Users/u/AppData/Roaming/RidgeRiceTalk/diagnostics-native.log',
      candidates,
    })
    expect(text).toContain('模块：原生音频处理（Rust + RNNoise）')
    expect(text).toContain('错误原文：原生降噪模块未编译（.node 文件不存在），使用浏览器内置处理')
    expect(text).toContain('命中文件：未找到可加载的 .node')
    expect(text).toContain('资源目录：C:/app/resources')
    expect(text).toContain('候选路径（2）：')
    expect(text).toContain('  [不存在] C:/app/resources/audio-processor/index.node')
    expect(text).toContain('  [存在] C:/app/dist-electron/main/audio-processor/index.node')
    expect(text).toContain('版本：v1.10.0')
  })

  it('候选路径缺失时给出「未上报」占位而不是空行', () => {
    const text = formatNativeAudioFailureReport({ reason: '原生模块导出无效' })
    expect(text).toContain('候选路径（0）：')
    expect(text).toContain('(未上报候选路径)')
    expect(text).toContain('命中文件：未找到可加载的 .node')
  })

  it('卡片逐行展示含命中文件/资源目录/版本', () => {
    const lines = nativeAudioFailureDetailLines({
      reason: 'x',
      resolvedPath: 'C:/a/index.node',
      resourcesPath: 'C:/res',
      dirname: 'C:/main',
      appVersion: '1.10.0',
    })
    expect(lines).toContain('命中文件：C:/a/index.node')
    expect(lines).toContain('资源目录：C:/res')
    expect(lines).toContain('主进程目录：C:/main')
    expect(lines).toContain('版本：v1.10.0')
  })

  it('EasyTier 缺失文本含二进制路径/是否存在/资源目录', () => {
    const text = formatEasyTierFailureReport({
      binPath: 'C:/app/resources/easytier/easytier-core.exe',
      exists: false,
      resourcesPath: 'C:/app/resources',
      appVersion: '1.10.0',
    })
    expect(text).toContain('模块：虚拟局域网（EasyTier 组件）')
    expect(text).toContain('二进制路径：C:/app/resources/easytier/easytier-core.exe')
    expect(text).toContain('是否存在：不存在（组件缺失）')
    expect(text).toContain('资源目录：C:/app/resources')
    expect(text).toContain('版本：v1.10.0')
  })
})
