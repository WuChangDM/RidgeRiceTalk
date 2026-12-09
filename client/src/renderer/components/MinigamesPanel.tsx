import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Gamepad2, Sword, Puzzle, Grid3x3, Hash, ArrowLeft, Users, User, Copy, Check, Loader2,
  Eye, Moon, Plane, Spade, Trophy, Send, MessageCircle, UserPlus, Bot, Crown, Play,
} from 'lucide-react'
import {
  getMinigames,
  joinMinigameRoom,
  getMinigameRooms,
  minigameAction,
  minigameChat,
  inviteToMinigame,
  submitScore,
  type MinigameInfo,
  type MinigameRoomItem,
} from '../../shared/api-core'
import { useAuthStore } from '@stores/auth/authStore'
import { usePresenceStore } from '@stores/presence/presenceStore'
import { useUIStore } from '@stores/ui/uiStore'
import { flushPendingScores, countPendingScores } from '@lib/pendingScoreQueue'
import {
  useMinigameStore,
  isSinglePlayerGame,
  type GameWithMeta,
  type MinigamePlayer,
} from '@stores/minigame/minigameStore'
import { refreshMinigameState } from '@stores/minigame/authoritative'
import { UiTabs } from '@components/ui/UiTabs'
import TicTacToeOnline from './games/TicTacToeOnline'
import TicTacToeLocal from './games/TicTacToeLocal'
import ChessLocalGame from './games/ChessLocalGame'
import XiangqiGame from './games/XiangqiGame'
import GomokuGame from './games/GomokuGame'
import Game2048 from './games/Game2048'
import WerewolfGame from './games/werewolf/WerewolfGame'
import LudoGame from './games/LudoGame'
import DoudizhuGame from './games/DoudizhuGame'
import RiichiMahjongGame from './games/RiichiMahjongGame'
import GameAudioSettingsPanel from './games/GameAudioSettingsPanel'
import { preloadAllGameAudio, resumeGameAudio } from '@lib/audioManager'

// 已知游戏的前端展示元数据（与后端 /minigames/list 合并）。
// 单机游戏（category=single）无需房间、各自有排行榜；多人游戏（multi）走房间流程。
const GAME_META: Record<string, Omit<GameWithMeta, 'id' | 'players'>> = {
  // —— 单机（设计 §15.3.3 / §15.7.4）——
  '2048': { name: '2048', description: '数字合成益智，冲击最高分', icon: <Hash size={24} />, playersText: '排行榜 · 最高分', color: '#16a085' },
  'tictactoe-local': { name: '井字棋（单机）', description: '与完美 AI 对战，挑战最高连胜', icon: <Bot size={24} />, playersText: '排行榜 · 最高连胜', color: '#f39c12' },
  'chess-local': { name: '国际象棋（单机）', description: '与贪心 AI 对战，比拼最短用时', icon: <Sword size={24} />, playersText: '排行榜 · 最短用时', color: '#e74c3c' },
  'xiangqi-local': { name: '中国象棋（单机）', description: '与 αβ 搜索 AI 对弈，比拼最短用时', icon: <Crown size={24} />, playersText: '排行榜 · 最短用时', color: '#c0392b' },
  // —— 多人联机 ——
  tictactoe: { name: '井字棋', description: '经典三子棋对战', icon: <Puzzle size={24} />, playersText: '2人', color: '#f39c12' },
  chess: { name: '国际象棋', description: '策略棋盘对战', icon: <Sword size={24} />, playersText: '2人', color: '#e74c3c' },
  xiangqi: { name: '中国象棋', description: '楚河汉界策略对战', icon: <Crown size={24} />, playersText: '2人', color: '#d35400' },
  gobang: { name: '五子棋', description: '五子连珠对战', icon: <Grid3x3 size={24} />, playersText: '2人', color: '#9b59b6' },
  werewolf: { name: '狼人杀', description: '阵营推理派对游戏', icon: <Moon size={24} />, playersText: '6人', color: '#8e44ad' },
  ludo: { name: '飞行棋', description: '多人掷骰子竞速', icon: <Plane size={24} />, playersText: '2-4人', color: '#27ae60' },
  doudizhu: { name: '斗地主', description: '三人扑克竞技', icon: <Spade size={24} />, playersText: '3人', color: '#c0392b' },
  riichi: { name: '日本麻将', description: '四人立直麻将（东风/半庄）', icon: <Grid3x3 size={24} />, playersText: '4人', color: '#16a085' },
}

// 大厅条目的本地扩展：`localPreview` 标记「仅本地预览入口」，不计入分类计数。
type LobbyGame = GameWithMeta & { localPreview?: boolean }

// task-64：服务端 task-63（日麻协议）尚未上线到目标环境时，本地补一张入口卡片，
// 点进去是可浏览/可退出的空牌桌（4 座 + 手牌 + 动作条骨架）。
// 元数据必须与服务端注册表完全一致（`server/features/minigames/handler.go:66`
// `{ID:"riichi", Name:"日本麻将", Players:4, Online:true, Category:"multi"}`），
// 这样服务端一旦下发同 id 卡片不会跳分类/改名；仅按 id 去重，服务端项优先。
// 标记 localPreview：进「多人游戏」卡片区但**不计入分类计数**（避免旧服务端凭空多一个游戏）。
// TODO(task-64): 服务端 /minigames/list 正式下发 riichi 后删除本回退。
const RIICHI_SKELETON_ENTRY: LobbyGame = {
  id: 'riichi',
  name: '日本麻将',
  description: '四人立直麻将（东风/半庄）',
  icon: <Grid3x3 size={24} />,
  playersText: '4人',
  color: '#16a085',
  players: 4,
  category: 'multi',
  online: true,
  localPreview: true,
}

const FALLBACK_ICON = <Gamepad2 size={24} />
const FALLBACK_COLOR = '#3498db'

// 1.9.6-C1：五子棋在服务端是多人项目（category=multi），大厅没有「单机练习」入口，
// 于是 GomokuGame 的本地对局分支（单机悔棋、自由规则无禁手）在 UI 上不可达。
// 本地补一张「五子棋（单机）」卡片：进入后无会话 → isLocal=true → 本地对局 + 单机悔棋。
// 标记 localPreview：不计入「单机游戏 (N)」分类计数（不虚构服务端游戏数）。
// 不参与排行榜（GomokuGame 本地模式不上报成绩）；禁手口径与多人一致：不做禁手。
const GOBANG_LOCAL_ENTRY: LobbyGame = {
  id: 'gobang-local',
  name: '五子棋（单机）',
  description: '15 路自由规则练习（无禁手）',
  icon: <Grid3x3 size={24} />,
  playersText: '本地练习 · 无禁手',
  color: '#9b59b6',
  players: 1,
  category: 'single',
  online: false,
  localPreview: true,
}

interface ChatMessage {
  id: string
  userId: string
  username: string
  content: string
  timestamp: number
}

/** 游戏内聊天（设计 L23）：等待房间与对局中都可用的浮动面板。 */
function MinigameChat({ sessionId }: { sessionId: string }) {
  const user = useAuthStore((s) => s.user)
  const [open, setOpen] = useState(false)
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [draft, setDraft] = useState('')
  const listRef = useRef<HTMLDivElement | null>(null)
  const seenRef = useRef<Set<string>>(new Set())

  // 收到房间聊天广播（App.tsx 转发 rrt:minigame_chat）
  useEffect(() => {
    const onChat = (e: Event) => {
      const detail = (e as CustomEvent).detail as any
      if (!detail || detail.sessionId !== sessionId || !detail.content) return
      const id = `${detail.userId}-${detail.timestamp}-${detail.content}`
      if (seenRef.current.has(id)) return
      seenRef.current.add(id)
      setMessages((prev) => [...prev, {
        id,
        userId: detail.userId || '',
        username: detail.username || detail.userId || '未知',
        content: detail.content,
        timestamp: detail.timestamp || Math.floor(Date.now() / 1000),
      }])
    }
    window.addEventListener('rrt:minigame_chat', onChat)
    return () => window.removeEventListener('rrt:minigame_chat', onChat)
  }, [sessionId])

  // 切换房间时清空历史（聊天不落库，仅本次会话内可见）
  useEffect(() => {
    setMessages([])
    seenRef.current.clear()
  }, [sessionId])

  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight
  }, [messages, open])

  const handleSend = async () => {
    const content = draft.trim()
    if (!content) return
    setDraft('')
    try {
      await minigameChat(sessionId, content)
      // 自己发的消息不会回广播（服务端广播给房间订阅者），本地先回显
      const id = `${user?.id}-local-${Date.now()}`
      seenRef.current.add(id)
      setMessages((prev) => [...prev, {
        id,
        userId: user?.id || '',
        username: user?.displayName || user?.username || '我',
        content,
        timestamp: Math.floor(Date.now() / 1000),
      }])
    } catch {
      // 发送失败静默：聊天不是对局关键路径
    }
  }

  return (
    <div style={{ position: 'absolute', right: 16, bottom: 16, width: 260, zIndex: 20 }}>
      {open ? (
        <div style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderRadius: 'var(--radius)', display: 'flex', flexDirection: 'column', maxHeight: 320 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '8px 10px', borderBottom: '1px solid var(--border)' }}>
            <span style={{ fontSize: 13, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 6 }}>
              <MessageCircle size={14} /> 房间聊天
            </span>
            <button className="icon-btn" onClick={() => setOpen(false)}><ArrowLeft size={14} /></button>
          </div>
          <div ref={listRef} style={{ flex: 1, overflowY: 'auto', padding: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
            {messages.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', textAlign: 'center', padding: 12 }}>还没有消息</div>
            ) : messages.map((m) => (
              <div key={m.id} style={{ fontSize: 12 }}>
                <span style={{ color: m.userId === user?.id ? 'var(--accent)' : 'var(--text-secondary)' }}>{m.username}：</span>
                <span>{m.content}</span>
              </div>
            ))}
          </div>
          <div style={{ display: 'flex', gap: 6, padding: 8, borderTop: '1px solid var(--border)' }}>
            <input
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') void handleSend() }}
              placeholder="说点什么…"
              maxLength={2000}
              style={{ flex: 1, minWidth: 0, padding: '6px 8px', fontSize: 12, borderRadius: 6, border: '1px solid var(--border)', background: 'var(--bg-primary)', color: 'var(--text-primary)' }}
            />
            <button className="icon-btn" onClick={handleSend} title="发送"><Send size={14} /></button>
          </div>
        </div>
      ) : (
        <button className="track-btn" onClick={() => setOpen(true)} style={{ float: 'right' }}>
          <MessageCircle size={14} /> 聊天
        </button>
      )}
    </div>
  )
}

export default function MinigamesPanel() {
  const user = useAuthStore((s) => s.user)
  const members = usePresenceStore((s) => s.members)
  const fetchMembers = usePresenceStore((s) => s.fetchMembers)
  const wsConnected = useUIStore((s) => s.wsConnected)
  const addToast = useUIStore((s) => s.addToast)

  // S-4：补报离线成绩。面板打开（挂载）与 WS 重连成功（wsConnected 翻转）时各尝试一次；
  // 提交走 HTTP，与 WS 通路独立，挂载时即使 WS 未连也可成功。队列空/无本人条目时
  // flush 直接返回；成功 N 条以 toast 轻提示，失败保留队列下次再试（fail-fast 在模块内）。
  useEffect(() => {
    if (!user?.id || countPendingScores() === 0) return
    void flushPendingScores({
      currentUserId: user.id,
      submit: (entry) => submitScore(entry.gameType, entry.score),
    })
      .then(({ synced }) => {
        if (synced > 0) addToast({ type: 'success', title: `已同步 ${synced} 条离线成绩` })
      })
      .catch(() => { /* 补报失败静默，队列保留 */ })
  }, [user?.id, wsConnected, addToast])

  const view = useMinigameStore((s) => s.view)
  const selectedGame = useMinigameStore((s) => s.selectedGame)
  const currentSession = useMinigameStore((s) => s.currentSession)
  const players = useMinigameStore((s) => s.players)
  const spectators = useMinigameStore((s) => s.spectators)
  const myRole = useMinigameStore((s) => s.myRole)
  const setView = useMinigameStore((s) => s.setView)
  const setSelectedGame = useMinigameStore((s) => s.setSelectedGame)
  const setCurrentSession = useMinigameStore((s) => s.setCurrentSession)
  const setPlayers = useMinigameStore((s) => s.setPlayers)
  const setSpectators = useMinigameStore((s) => s.setSpectators)
  const setMyRole = useMinigameStore((s) => s.setMyRole)
  const reset = useMinigameStore((s) => s.reset)
  const setGameState = useMinigameStore((s) => s.setGameState)
  const storeSetError = useMinigameStore((s) => s.setError)
  const storeSetLoading = useMinigameStore((s) => s.setLoading)
  const loading = useMinigameStore((s) => s.loading)
  const error = useMinigameStore((s) => s.error)

  const [games, setGames] = useState<GameWithMeta[]>([])
  const [rooms, setRooms] = useState<MinigameRoomItem[]>([])
  // task-75：冷启动/刷新后「我在局内且正在进行」的会话（最多 3 条），用于恢复入口。
  const [resumable, setResumable] = useState<MinigameRoomItem[]>([])
  const [copied, setCopied] = useState(false)
  const [ruleMode, setRuleMode] = useState<'classic' | 'laizi'>('classic')
  const [category, setCategory] = useState<'single' | 'multi'>('single')
  const [inviteOpen, setInviteOpen] = useState(false)
  const [invitedTo, setInvitedTo] = useState<string | null>(null)

  // 分类：优先用服务端 category，回退按 localOnly / 人数推断
  const singleGames = useMemo(() => games.filter((g) => isSinglePlayerGame(g)), [games])
  const multiGames = useMemo(() => games.filter((g) => !isSinglePlayerGame(g)), [games])
  // 计数排除本地预览入口（localPreview），避免旧服务端凭空多出「1 个多人游戏」
  const countSingle = useMemo(() => games.filter((g) => isSinglePlayerGame(g) && !(g as LobbyGame).localPreview).length, [games])
  const countMulti = useMemo(() => games.filter((g) => !isSinglePlayerGame(g) && !(g as LobbyGame).localPreview).length, [games])
  const gameIsSingle = isSinglePlayerGame(selectedGame)

  // 刷新房间列表（按 gameType 查询，Space 由 JWT claim 解析）
  const refreshRooms = async () => {
    if (!selectedGame) return
    try {
      const res: any = await getMinigameRooms(undefined, selectedGame.id)
      setRooms(res?.data?.games || [])
    } catch (e: any) {
      setRooms([])
      storeSetError(e?.message || '加载房间列表失败')
    }
  }

  // task-75：查询「我在局内且正在进行」的会话，供面板顶部恢复条使用。
  // 服务端 /minigames/rooms 已返回每个房间的 players[]，客户端自行筛选即可，
  // 不需要新增接口；ended / 已被移出 players 的会话一律不显示。
  const loadResumable = async () => {
    if (!user?.id) {
      setResumable([])
      return
    }
    try {
      const res: any = await getMinigameRooms()
      const list: MinigameRoomItem[] = res?.data?.games || []
      const mine = list.filter(
        (g) =>
          g.status === 'playing' &&
          (g.players || []).some((p) => p.userId === user.id)
      )
      // 最近的会话优先（sessionId 为递增雪花 ID，可作 updatedAt 的排序代理），
      // 并按 sessionId 去重，避免同一局重复出现。
      const seen = new Set<string>()
      const recent = mine
        .filter((g) => (seen.has(g.sessionId) ? false : (seen.add(g.sessionId), true)))
        .sort((a, b) => (a.sessionId < b.sessionId ? 1 : a.sessionId > b.sessionId ? -1 : 0))
      setResumable(recent.slice(0, 3))
    } catch {
      // 恢复条是辅助入口：查询失败静默，不影响大厅/房间主流程
      setResumable([])
    }
  }

  const gameDisplayName = (gameType: string): string =>
    games.find((g) => g.id === gameType)?.name
    || GAME_META[gameType]?.name
    || (gameType ? gameType : '小游戏')

  // 面板挂载、回到大厅/房间列表、WS 重连成功时各刷新一次（对局中不刷新，避免多余请求）。
  useEffect(() => {
    if (view === 'game') return
    void loadResumable()
  }, [user?.id, view, wsConnected])

  // 进入任一游戏视图时预解码全部小游戏音效（幂等；失败静默，不影响游戏）。
  useEffect(() => {
    if (view !== 'game') return
    void preloadAllGameAudio()
  }, [view])

  // 点击恢复条：构造会话 → 拉权威局面 → 直接渲染牌桌（复用各游戏组件）。
  // 不做全局自动跳转，用户显式点击才进入，避免打断当前操作。
  const handleResumeRoom = async (room: MinigameRoomItem) => {
    storeSetError(null)
    const meta = games.find((g) => g.id === room.gameType) || (() => {
      const m = GAME_META[room.gameType]
      if (!m) return null
      return {
        id: room.gameType,
        ...m,
        players: room.players?.length || 2,
      } as GameWithMeta
    })()
    if (!meta) {
      storeSetError('该游戏暂不支持恢复')
      return
    }
    setSelectedGame(meta)
    setPlayers(room.players || [])
    setSpectators(room.spectators || [])
    setMyRole((room.players || []).some((p) => p.userId === user?.id) ? 'player' : 'spectator')
    setGameState(null)
    setCurrentSession({
      sessionId: room.sessionId,
      gameType: room.gameType,
      spaceId: '',
      bindChannelId: room.bindChannelId,
      hostId: room.hostId,
      status: 'playing',
      isActive: true,
      players: room.players,
      spectators: room.spectators,
    })
    setView('game')
    setResumable((prev) => prev.filter((r) => r.sessionId !== room.sessionId))
    // 进对局前拉权威局面（手牌/牌河/副露/点数/awaiting 全部以服务端为准）
    refreshMinigameState(room.sessionId)
  }

  // Load games list
  useEffect(() => {
    storeSetLoading(true)
    getMinigames()
      .then((res: any) => {
        const list = res?.data || []
        const mapped = list.map((raw: MinigameInfo & Record<string, any>) => {
          const meta = GAME_META[raw.id]
          return {
            id: raw.id,
            name: meta?.name || raw.name || '未知游戏',
            description: meta?.description || '',
            icon: meta?.icon || FALLBACK_ICON,
            playersText: meta?.playersText || (raw.players ? `${raw.players}人` : '多人'),
            color: meta?.color || FALLBACK_COLOR,
            players: raw.players,
            // 服务端分类与排行榜元数据（设计 §15.3.3 / §15.7.4）
            category: raw.category,
            minPlayers: raw.minPlayers,
            localOnly: raw.localOnly,
            online: raw.online,
            scoreDimension: raw.scoreDimension,
            scoreOrder: raw.scoreOrder,
          } as GameWithMeta
        })
        const withRiichi = mapped.some((game: GameWithMeta) => game.id === 'riichi') ? mapped : [...mapped, RIICHI_SKELETON_ENTRY]
        setGames(withRiichi.some((game: GameWithMeta) => game.id === 'gobang-local') ? withRiichi : [...withRiichi, GOBANG_LOCAL_ENTRY])
      })
      .catch((e: any) => {
        setGames([])
        storeSetError(e?.message || '加载游戏列表失败')
      })
      .finally(() => storeSetLoading(false))
  }, [storeSetLoading])

  // Poll room list while in the multiplayer room lobby (no active session)
  useEffect(() => {
    if (view !== 'rooms' || !selectedGame || gameIsSingle || currentSession) return

    refreshRooms()
    const interval = setInterval(refreshRooms, 3000)
    return () => clearInterval(interval)
  }, [view, selectedGame, gameIsSingle, currentSession])

  // Poll authoritative state while in the waiting room.
  // 依赖用 sessionId 这个原始值而非 session 对象：轮询会写 session，
  // 若依赖对象会「写入 → 重跑 → 再写入」自我循环，导致界面卡死。
  //
  // 注意：这里的 3s 轮询只负责等待室的玩家列表刷新。
  // 对局中的「在线心跳」（T6-C1：思考超过 60s 被判负）由 App.tsx 的
  // minigamePresenceHeartbeat 负责 —— 它挂在应用级、与面板视图/挂载解耦。
  useEffect(() => {
    const sessionId = currentSession?.sessionId
    if (view !== 'rooms' || !sessionId) return
    refreshMinigameState(sessionId)
    const interval = setInterval(() => { void refreshMinigameState(sessionId) }, 3000)
    return () => clearInterval(interval)
  }, [view, currentSession?.sessionId, selectedGame])

  // 订阅房间 WS 事件（房主/玩家才能实时收到 player_joined / move_made 等广播）。
  // 换房先退订旧房、卸载时退订，避免服务端继续向已销毁的面板广播；
  // 掉线重连后的补订阅由 App.tsx 的 onopen 负责。
  useEffect(() => {
    const sessionId = currentSession?.sessionId
    const sendWS = (window as any).rrtSendWS as ((msg: any) => void) | undefined
    if (!sessionId || !sendWS) return
    sendWS({ type: 'subscribe_room', payload: { sessionId } })
    return () => sendWS({ type: 'unsubscribe_room', payload: { sessionId } })
  }, [currentSession?.sessionId])


  const handleSelectGame = (game: GameWithMeta) => {
    storeSetError(null)
    // 用户手势：解锁 AudioContext（浏览器/Electron 自动播放策略），失败静默。
    void resumeGameAudio()
    setSelectedGame(game)
    if (isSinglePlayerGame(game)) {
      // 单机游戏：无需房间，直接进入游戏（同时清掉可能残留的联机会话）
      setCurrentSession(null)
      setPlayers([])
      setSpectators([])
      setMyRole(null)
      setGameState(null)
      setView('game')
      return
    }
    setView('rooms')
  }

  const handleCreateRoom = async () => {
    if (!selectedGame) return
    storeSetError(null)
    storeSetLoading(true)
    // 建房前清掉上一局的残留局面/会话
    setCurrentSession(null)
    setPlayers([])
    setSpectators([])
    setGameState(null)
    try {
      const res: any = await joinMinigameRoom(selectedGame.id, selectedGame.id === 'doudizhu' ? { ruleMode } : undefined)
      const session = res?.data
      if (session) {
        setCurrentSession(session)
        setPlayers(session.players || [])
        setSpectators(session.spectators || [])
        setMyRole('player')
        setView('rooms')
        refreshMinigameState(session.sessionId)
      }
    } catch (e: any) {
      storeSetError(e?.message || '创建房间失败')
    } finally {
      storeSetLoading(false)
    }
  }

  const handleJoinRoom = async (room: MinigameRoomItem) => {
    if (!selectedGame) return
    storeSetError(null)
    storeSetLoading(true)
    setCurrentSession(null)
    setPlayers([])
    setSpectators([])
    setGameState(null)
    try {
      const res: any = await joinMinigameRoom(selectedGame.id, { sessionId: room.sessionId })
      const session = res?.data
      if (session) {
        setCurrentSession(session)
        setPlayers(session.players || [])
        setSpectators(session.spectators || [])
        const isPlayer = session.players?.some((p: MinigamePlayer) => p.userId === user?.id)
        setMyRole(isPlayer ? 'player' : 'spectator')
        // 等待中的房间先停在等待页（等房主开局）；已开局直接进对局/观战。
        const inProgress = session.status === 'playing' || session.status === 'ended'
        setView(isPlayer && !inProgress ? 'rooms' : 'game')
        // 进对局前先拉权威局面，避免空棋盘/空手牌
        refreshMinigameState(session.sessionId)
      }
    } catch (e: any) {
      storeSetError(e?.message || '加入房间失败')
    } finally {
      storeSetLoading(false)
    }
  }

  const handleStartGame = async () => {
    if (!currentSession || !selectedGame) return
    const isOnlineMultiplayer = !isSinglePlayerGame(selectedGame) && (selectedGame.players || 2) > 1
    if (!isOnlineMultiplayer) return
    try {
      await minigameAction(currentSession.sessionId, 'game_start', {})
      setCurrentSession({ ...currentSession, status: 'playing' })
      setView('game')
      refreshMinigameState(currentSession.sessionId)
    } catch (e: any) {
      storeSetError(e?.message || '开始游戏失败')
    }
  }

  const handleEnterGame = () => {
    if (!currentSession) return
    setView('game')
    refreshMinigameState(currentSession.sessionId)
  }

  const handleCopyRoomId = () => {
    if (!currentSession?.sessionId) return
    navigator.clipboard.writeText(currentSession.sessionId).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    })
  }

  const handleInvite = async (toUserId: string) => {
    if (!currentSession) return
    try {
      await inviteToMinigame(currentSession.sessionId, toUserId)
      setInvitedTo(toUserId)
      setTimeout(() => setInvitedTo(null), 2000)
    } catch (e: any) {
      storeSetError(e?.message || '邀请失败')
    }
  }

  const handleBackToLobby = () => {
    reset()
    setView('lobby')
  }

  const handleBackToGameLobby = () => {
    setCurrentSession(null)
    setPlayers([])
    setSpectators([])
    setMyRole(null)
    setGameState(null)
    setView('rooms')
  }

  // 可邀请对象：在线成员中排除自己与已在房间内的人
  const inviteCandidates = useMemo(() => {
    const inRoom = new Set([...(players || []), ...(spectators || [])].map((p) => p.userId))
    return members.filter((m) => m.userId !== user?.id && !inRoom.has(m.userId))
  }, [members, players, spectators, user?.id])

  // 打开邀请面板时确保成员名单已加载（成员列表由在线状态模块统一拉取）
  useEffect(() => {
    if (inviteOpen && members.length === 0) void fetchMembers()
  }, [inviteOpen, members.length, fetchMembers])

  // task-75：恢复条（面板顶部）。只在存在「我在局内且进行中」的会话时出现；
  // 点击进入对应牌桌，不做自动跳转。最多 3 条，避免刷屏。
  const resumeBar = resumable.length > 0 ? (
    <div data-testid="minigame-resume-bar" style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 16 }}>
      {resumable.map((room) => (
        <button
          key={room.sessionId}
          type="button"
          data-testid={`minigame-resume-${room.sessionId}`}
          onClick={() => { void handleResumeRoom(room) }}
          style={{
            display: 'flex', alignItems: 'center', gap: 10, padding: '10px 14px',
            borderRadius: 'var(--radius)', border: '1px solid var(--accent)',
            background: 'var(--accent-soft, rgba(88,101,242,0.12))',
            color: 'var(--text-primary)', cursor: 'pointer', textAlign: 'left', fontSize: 13,
          }}
        >
          <span aria-hidden style={{ width: 8, height: 8, borderRadius: '50%', background: '#2ecc71', flexShrink: 0 }} />
          <span style={{ flex: 1 }}>
            你有一局进行中的「{gameDisplayName(room.gameType)}」
            <span style={{ color: 'var(--text-secondary)', marginLeft: 6 }}>· 房间 #{room.sessionId.slice(-6)}</span>
          </span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: 'var(--accent)', fontWeight: 600 }}>
            <Play size={12} /> 回到对局
          </span>
        </button>
      ))}
    </div>
  ) : null

  // ---- Game view ----
  if (view === 'game' && selectedGame) {
    const onExit = () => {
      if (isSinglePlayerGame(selectedGame)) {
        handleBackToLobby()
      } else {
        handleBackToGameLobby()
      }
    }

    const renderGame = (): ReactNode => {
      switch (selectedGame.id) {
        // 单机（本地实现，无服务端会话）
        case '2048': return <Game2048 onExit={onExit} />
        case 'tictactoe-local': return <TicTacToeLocal onExit={onExit} />
        case 'chess-local': return <ChessLocalGame onExit={onExit} />
        case 'xiangqi-local': return <XiangqiGame onExit={onExit} />
        // 多人联机
        case 'tictactoe': return currentSession ? <TicTacToeOnline onExit={onExit} /> : <TicTacToeLocal onExit={onExit} />
        case 'gobang-local': return <GomokuGame onExit={onExit} />
        case 'gobang': return <GomokuGame onExit={onExit} />
        case 'chess': return <ChessLocalGame onExit={onExit} />
        case 'xiangqi': return <XiangqiGame onExit={onExit} />
        case 'werewolf': return <WerewolfGame onExit={onExit} />
        case 'ludo': return <LudoGame onExit={onExit} />
        case 'doudizhu': return <DoudizhuGame onExit={onExit} />
        // 日麻（task-64）：骨架阶段无服务端会话，直接进空牌桌；接线后改为按 currentSession 渲染
        case 'riichi': return <RiichiMahjongGame onExit={onExit} />
        default:
          return (
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 16 }}>
              <div style={{ fontSize: 18, color: 'var(--text-secondary)' }}>该游戏尚未实现</div>
              <button className="track-btn" onClick={onExit}><ArrowLeft size={14} /> 返回</button>
            </div>
          )
      }
    }

    return (
      <div className="feature-panel" style={{ position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        {error && (
          <div style={{ position: 'absolute', top: 12, left: 0, right: 0, textAlign: 'center', color: '#e74c3c', fontSize: 13 }}>{error}</div>
        )}
        {renderGame()}
        {currentSession && <MinigameChat sessionId={currentSession.sessionId} />}
      </div>
    )
  }

  // ---- Room waiting view ----
  if (view === 'rooms' && currentSession && selectedGame && !gameIsSingle) {
    const isHost = currentSession.hostId === user?.id
    const minPlayers = selectedGame.minPlayers || selectedGame.players || 2
    const maxPlayers = selectedGame.players || 2
    const canStart = players.length >= minPlayers && currentSession.status === 'waiting' && isHost
    const isSpectator = myRole === 'spectator'

    return (
      <div className="feature-panel" style={{ position: 'relative' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16 }}>
          <button className="icon-btn" onClick={handleBackToGameLobby}><ArrowLeft size={16} /></button>
          <div style={{ width: 36, height: 36, borderRadius: 8, background: `${selectedGame.color}20`, display: 'flex', alignItems: 'center', justifyContent: 'center', color: selectedGame.color }}>{selectedGame.icon}</div>
          <div>
            <h2 style={{ fontSize: 18, margin: 0 }}>{selectedGame.name}</h2>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>房间 #{currentSession.sessionId.slice(-6)}</div>
          </div>
          {isSpectator && (
            <span style={{ marginLeft: 'auto', fontSize: 12, color: '#9b59b6', background: 'rgba(155,89,182,0.15)', padding: '2px 10px', borderRadius: 10 }}>
              <Eye size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} />观战模式
            </span>
          )}
        </div>

        <div style={{ background: 'var(--bg-secondary)', borderRadius: 'var(--radius)', padding: 16, marginBottom: 16 }}>
          <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 12 }}>房间号</div>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              readOnly
              value={currentSession.sessionId}
              style={{ flex: 1, padding: '8px 12px', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--bg-primary)', fontSize: 13, color: 'var(--text-primary)' }}
            />
            <button className="track-btn" onClick={handleCopyRoomId}>
              {copied ? <Check size={14} /> : <Copy size={14} />}
              {copied ? '已复制' : '复制'}
            </button>
            <button className="track-btn" onClick={() => setInviteOpen((v) => !v)}>
              <UserPlus size={14} /> 邀请
            </button>
          </div>

          {inviteOpen && (
            <div style={{ marginTop: 12, borderTop: '1px solid var(--border)', paddingTop: 12 }}>
              <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>邀请在线成员</div>
              {inviteCandidates.length === 0 ? (
                <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>暂无可邀请的在线成员</div>
              ) : (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                  {inviteCandidates.map((m) => (
                    <button key={m.userId} className="track-btn" onClick={() => handleInvite(m.userId)}>
                      <User size={12} /> {m.username}
                      {invitedTo === m.userId ? ' · 已邀请' : ''}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        <div style={{ background: 'var(--bg-secondary)', borderRadius: 'var(--radius)', padding: 16, marginBottom: 16 }}>
          <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 12 }}>
            玩家列表 ({players.length}/{maxPlayers}{minPlayers !== maxPlayers ? `，最少 ${minPlayers} 人` : ''})
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {players.map((p) => (
              <div key={p.userId} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14 }}>
                <User size={14} />
                {p.username}
                {p.userId === currentSession.hostId && <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>(房主)</span>}
              </div>
            ))}
            {players.length === 0 && (
              <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>暂无玩家</div>
            )}
          </div>
        </div>

        {spectators.length > 0 && (
          <div style={{ background: 'var(--bg-secondary)', borderRadius: 'var(--radius)', padding: 16, marginBottom: 16 }}>
            <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 12 }}>观战者 ({spectators.length})</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {spectators.map((s) => (
                <div key={s.userId} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14, color: 'var(--text-secondary)' }}>
                  <Eye size={14} />
                  {s.username}
                </div>
              ))}
            </div>
          </div>
        )}

        {error && <div style={{ color: '#e74c3c', fontSize: 13, marginBottom: 12 }}>{error}</div>}

        {!isSpectator && currentSession.status === 'waiting' && (
          <button
            className="track-btn"
            onClick={handleStartGame}
            disabled={!canStart || loading}
            style={{
              width: '100%',
              justifyContent: 'center',
              opacity: canStart ? 1 : 0.5,
              cursor: canStart ? 'pointer' : 'not-allowed',
            }}
          >
            {loading ? <Loader2 size={14} className="spin" /> : null}
            {canStart ? '开始游戏' : (isHost ? `等待玩家加入 (${players.length}/${minPlayers})` : '等待房主开始')}
          </button>
        )}

        {(currentSession.status === 'playing' || currentSession.status === 'ended') && !isSpectator && (
          <button className="track-btn" onClick={handleEnterGame} style={{ width: '100%', justifyContent: 'center' }}>
            {currentSession.status === 'ended' ? '查看结果 / 再来一局' : '进入对局'}
          </button>
        )}

        {(currentSession.status === 'playing' || currentSession.status === 'ended') && isSpectator && (
          <button className="track-btn" onClick={handleEnterGame} style={{ width: '100%', justifyContent: 'center' }}>
            进入观战
          </button>
        )}

        <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 12, textAlign: 'center' }}>
          将房间号分享给好友，或点击「邀请」拉人，即可开始对局
        </div>

        <MinigameChat sessionId={currentSession.sessionId} />
      </div>
    )
  }

  // ---- Multiplayer room lobby ----
  if (view === 'rooms' && selectedGame && !gameIsSingle) {
    const minPlayers = selectedGame.minPlayers || selectedGame.players || 2
    const maxPlayers = selectedGame.players || 2
    return (
      <div className="feature-panel">
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16 }}>
          <button className="icon-btn" onClick={handleBackToLobby}><ArrowLeft size={16} /></button>
          <div style={{ width: 36, height: 36, borderRadius: 8, background: `${selectedGame.color}20`, display: 'flex', alignItems: 'center', justifyContent: 'center', color: selectedGame.color }}>{selectedGame.icon}</div>
          <h2 style={{ fontSize: 18, margin: 0 }}>{selectedGame.name}</h2>
          <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
            {minPlayers === maxPlayers ? `${maxPlayers} 人局` : `${minPlayers}-${maxPlayers} 人局`}
          </span>
          <button className="track-btn" onClick={handleCreateRoom} disabled={loading} style={{ marginLeft: 'auto' }}>
            {loading ? <Loader2 size={14} className="spin" /> : <Users size={14} />} 创建房间
          </button>
        </div>

        {resumeBar}

        {selectedGame.id === 'doudizhu' && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16, padding: '12px 16px', background: 'var(--bg-secondary)', borderRadius: 'var(--radius)' }}>
            <span style={{ fontSize: 14, fontWeight: 600 }}>规则模式</span>
            {(['classic', 'laizi'] as const).map((m) => (
              <button
                key={m}
                onClick={() => setRuleMode(m)}
                className="track-btn"
                style={{
                  padding: '6px 16px',
                  background: ruleMode === m ? selectedGame.color : 'transparent',
                  color: ruleMode === m ? '#fff' : 'var(--text-secondary)',
                  border: `1px solid ${ruleMode === m ? selectedGame.color : 'var(--border)'}`,
                  borderRadius: 'var(--radius)',
                  cursor: 'pointer',
                }}
              >
                {m === 'classic' ? '经典' : '癞子'}
              </button>
            ))}
            <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
              {ruleMode === 'laizi' ? '随机 2 个牌点为癞子，可代替任意牌（大小王除外）' : '标准斗地主规则'}
            </span>
          </div>
        )}

        {error && <div style={{ color: '#e74c3c', fontSize: 13, marginBottom: 12 }}>{error}</div>}

        <div>
          <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 8 }}>活跃房间</div>
          {rooms.length === 0 ? (
            <div style={{ fontSize: 13, color: 'var(--text-secondary)', padding: 16, textAlign: 'center' }}>
              暂无活跃房间，点击右上角「创建房间」开一局吧
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {rooms.map((room) => (
                <div
                  key={room.sessionId}
                  style={{
                    display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                    padding: 12, background: 'var(--bg-secondary)', borderRadius: 'var(--radius)',
                  }}
                >
                  <div style={{ fontSize: 14 }}>
                    房间 #{room.sessionId.slice(-6)}
                    <span style={{ fontSize: 12, color: 'var(--text-secondary)', marginLeft: 8 }}>
                      ({room.playerCount}/{maxPlayers})
                    </span>
                    {room.status === 'playing' && (
                      <span style={{ fontSize: 11, color: '#2ecc71', marginLeft: 8 }}>对局中</span>
                    )}
                  </div>
                  <button className="track-btn" onClick={() => handleJoinRoom(room)} disabled={loading}>
                    {room.status === 'playing' ? <><Eye size={12} /> 观战</> : '加入'}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    )
  }

  // ---- Lobby view ----
  const visibleGames = category === 'single' ? singleGames : multiGames
  return (
    <div className="feature-panel">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 12 }}>
        <h2 style={{ fontSize: 18 }}>小游戏</h2>
        <GameAudioSettingsPanel />
      </div>

      {resumeBar}

      <UiTabs
        value={category}
        onValueChange={(v) => { storeSetError(null); setCategory(v as 'single' | 'multi') }}
        items={[
          { value: 'single', label: `单机游戏 (${countSingle})`, icon: <Trophy size={14} /> },
          { value: 'multi', label: `多人游戏 (${countMulti})`, icon: <Users size={14} /> },
        ]}
        listAriaLabel="小游戏分类"
      />

      <div style={{ fontSize: 12, color: 'var(--text-secondary)', margin: '12px 0' }}>
        {category === 'single'
          ? '无需联机，点击即玩；每个游戏都有各自的排行榜。'
          : '创建或加入房间，和好友一起玩；房主点击开始后即可开局。'}
      </div>

      {error && <div style={{ color: '#e74c3c', fontSize: 13, marginBottom: 12 }}>{error}</div>}

      {loading && games.length === 0 ? (
        <div style={{ color: 'var(--text-secondary)', textAlign: 'center', padding: 40 }}>加载中...</div>
      ) : visibleGames.length === 0 ? (
        <div style={{ color: 'var(--text-secondary)', textAlign: 'center', padding: 40 }}>暂无可用游戏</div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 16 }}>
          {visibleGames.map((game) => (
            <div
              key={game.id}
              onClick={() => handleSelectGame(game)}
              style={{
                background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderRadius: 'var(--radius)',
                padding: 24, cursor: 'pointer', transition: '0.2s', textAlign: 'center',
              }}
              onMouseEnter={(e) => (e.currentTarget.style.borderColor = game.color)}
              onMouseLeave={(e) => (e.currentTarget.style.borderColor = 'var(--border)')}
            >
              <div style={{ width: 56, height: 56, borderRadius: 16, background: `${game.color}15`, display: 'flex', alignItems: 'center', justifyContent: 'center', color: game.color, margin: '0 auto 14px' }}>
                {game.icon}
              </div>
              <h3 style={{ fontSize: 16, marginBottom: 6 }}>{game.name}</h3>
              <p style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 10 }}>{game.description}</p>
              <span style={{ fontSize: 11, color: game.color, background: `${game.color}15`, padding: '2px 10px', borderRadius: 10 }}>{game.playersText}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
