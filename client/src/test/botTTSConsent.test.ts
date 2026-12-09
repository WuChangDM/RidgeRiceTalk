import { describe, it, expect, vi, beforeEach } from 'vitest'

// U20（DES-20261002-01 §5）：botStore.sendTTS 的两处原生 window.confirm 已上移到
// BotsPanel.handleSendTTS（confirmDialog），store 只保留纯数据流。
// 本文件验证 store 层契约：
//   1. hasTtsConsent=false → sendTTS 抛 BOT_TTS_CONSENT_REQUIRED（绝不弹 window.confirm）；
//   2. hasTtsConsent=null（加载中）→ sendTTS 抛 BOT_TTS_CONSENT_LOADING
//      （NJ-27：不再静默 return——静默吞点击是「点了发送毫无反应」的根因之一）；
//   3. grantTTSConsent 落库同意并置位；落库失败原样抛出（NJ-27：不再静默吞错，
//      静默会让用户点「同意」后无任何反馈且发送必然再失败，形成同意死循环）；
//   4. hasTtsConsent=true → sendTTS 正常调用 botTTS 并清空 ttsText。
vi.mock('@shared/api-core', () => ({
  botTTS: vi.fn(),
  recordTTSConsent: vi.fn(),
  getTTSConsent: vi.fn(),
  revokeTTSConsent: vi.fn(),
}))
import { useBotStore } from '@stores/bot/botStore'
import { botTTS, recordTTSConsent } from '@shared/api-core'

describe('botStore TTS consent（U20 确认交互上移后 / NJ-27 静默失败修复）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useBotStore.setState({
      ttsText: '你好',
      ttsVoice: '',
      ttsSpeed: 1,
      ttsPitch: 0,
      ttsVolume: 0,
      hasTtsConsent: false,
      botChannelId: 'default',
    } as any)
  })

  it('未同意时 sendTTS 抛 BOT_TTS_CONSENT_REQUIRED，不调 botTTS、不触 window.confirm', async () => {
    // happy-dom 未实现 window.confirm：若 store 仍直接调用会直接抛错（天然断言「不弹窗」）
    const promise = useBotStore.getState().sendTTS('ch-1')

    await expect(promise).rejects.toMatchObject({ code: 'BOT_TTS_CONSENT_REQUIRED' })
    expect(botTTS).not.toHaveBeenCalled()
    expect(useBotStore.getState().ttsText).toBe('你好') // 失败保留文本供重试
  })

  it('NJ-27: consent 加载中（null）时 sendTTS 抛 BOT_TTS_CONSENT_LOADING 而非静默返回', async () => {
    useBotStore.setState({ hasTtsConsent: null } as any)

    await expect(useBotStore.getState().sendTTS('ch-1')).rejects.toMatchObject({
      code: 'BOT_TTS_CONSENT_LOADING',
    })
    expect(botTTS).not.toHaveBeenCalled()
    expect(useBotStore.getState().ttsText).toBe('你好') // 失败保留文本供重试
  })

  it('grantTTSConsent 调 recordTTSConsent 并置 hasTtsConsent=true', async () => {
    ;(recordTTSConsent as any).mockResolvedValue({ code: 'OK' })

    await useBotStore.getState().grantTTSConsent()

    expect(recordTTSConsent).toHaveBeenCalledTimes(1)
    expect(useBotStore.getState().hasTtsConsent).toBe(true)
  })

  it('NJ-27: grantTTSConsent 落库失败时原样抛出且 hasTtsConsent 保持 false', async () => {
    ;(recordTTSConsent as any).mockRejectedValue(new Error('登录已过期，请重新登录'))

    await expect(useBotStore.getState().grantTTSConsent()).rejects.toThrow('登录已过期')
    expect(useBotStore.getState().hasTtsConsent).toBe(false)
  })

  it('已同意时 sendTTS 调用 botTTS 并清空 ttsText', async () => {
    ;(botTTS as any).mockResolvedValue({ code: 'OK' })
    useBotStore.setState({ hasTtsConsent: true } as any)

    await useBotStore.getState().sendTTS('ch-1')

    expect(botTTS).toHaveBeenCalledWith('你好', 'ch-1', undefined, 1, 0, 0)
    expect(useBotStore.getState().ttsText).toBe('')
  })
})
