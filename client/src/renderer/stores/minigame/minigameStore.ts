import type React from 'react'
import { create } from 'zustand'
import type { MinigameInfo, MinigameSession } from '@shared/api-core'
import { refreshMinigameState } from './authoritative'

export type MinigameView = 'lobby' | 'rooms' | 'game'

export interface MinigamePlayer {
  userId: string
  username: string
  joinedAt?: number
}

export interface GameWithMeta extends MinigameInfo {
  description?: string
  icon: React.ReactNode
  playersText: string
  color: string
  // 以下字段来自服务端 /minigames/list（设计 §15.3.3 / §15.7.4）。
  // 由服务端返回，客户端类型本地扩展——src/shared 由 web/shared 单向同步（已知问题 H1），
  // 在同步链路修复前不在共享源里改类型。
  category?: 'single' | 'multi'
  minPlayers?: number
  localOnly?: boolean
  online?: boolean
  scoreDimension?: string
  scoreOrder?: 'desc' | 'asc'
}

/** 单机游戏（无需房间，点击即玩，各自有排行榜） */
export function isSinglePlayerGame(game: GameWithMeta | null | undefined): boolean {
  if (!game) return false
  if (game.category) return game.category === 'single'
  // 回退规则：服务端未给 category 时按 localOnly / 人数判断
  return !!game.localOnly || (game.players ?? 0) <= 1
}

export interface MinigameState {
  view: MinigameView
  selectedGame: GameWithMeta | null
  currentSession: MinigameSession | null
  players: MinigamePlayer[]
  spectators: MinigamePlayer[]
  myRole: 'player' | 'spectator' | null
  gameState: any
  error: string | null
  loading: boolean

  // Actions
  setView: (view: MinigameView) => void
  setSelectedGame: (game: GameWithMeta | null) => void
  setCurrentSession: (session: MinigameSession | null) => void
  setPlayers: (players: MinigamePlayer[]) => void
  addPlayer: (player: MinigamePlayer) => void
  removePlayer: (userId: string) => void
  setSpectators: (spectators: MinigamePlayer[]) => void
  addSpectator: (spectator: MinigamePlayer) => void
  removeSpectator: (userId: string) => void
  setMyRole: (role: 'player' | 'spectator' | null) => void
  setGameState: (state: any) => void
  updateGameState: (updater: (state: any) => any) => void
  setError: (error: string | null) => void
  setLoading: (loading: boolean) => void
  reset: () => void
  /**
   * B1-2（NJ-12 族）：WS 断线重连后恢复本房间权威状态。
   * 房间订阅（subscribe_room）由 App onopen 统一补发；此处负责拉权威 state
   *（断线期间的对局推进/成员进出不丢）。无进行中会话时为空操作。
   */
  resubscribe: () => void
}

const initialState = {
  view: 'lobby' as MinigameView,
  selectedGame: null,
  currentSession: null,
  players: [],
  spectators: [],
  myRole: null as 'player' | 'spectator' | null,
  gameState: null,
  error: null,
  loading: false,
}

export type MinigameStore = MinigameState

export const useMinigameStore = create<MinigameState>((set) => ({
  ...initialState,

  setView: (view) => set({ view }),
  setSelectedGame: (selectedGame) => set({ selectedGame }),
  // 切换会话（含切到 null）时清空上一局的 gameState：各游戏组件的初始化都以
  // `!gameState` 为闸，残留局面会抑制初始化甚至渲染上一局的棋盘/手牌。
  // 同一 sessionId 的状态更新（如刷新 status）不清空。
  setCurrentSession: (currentSession) =>
    set((state) => ({
      currentSession,
      gameState:
        currentSession && state.currentSession?.sessionId === currentSession.sessionId
          ? state.gameState
          : null,
    })),
  setPlayers: (players) => set({ players }),
  addPlayer: (player) =>
    set((state) => ({
      players: state.players.some((p) => p.userId === player.userId)
        ? state.players
        : [...state.players, player],
    })),
  removePlayer: (userId) =>
    set((state) => ({
      players: state.players.filter((p) => p.userId !== userId),
    })),
  setSpectators: (spectators) => set({ spectators }),
  addSpectator: (spectator) =>
    set((state) => ({
      spectators: state.spectators.some((s) => s.userId === spectator.userId)
        ? state.spectators
        : [...state.spectators, spectator],
    })),
  removeSpectator: (userId) =>
    set((state) => ({
      spectators: state.spectators.filter((s) => s.userId !== userId),
    })),
  setMyRole: (myRole) => set({ myRole }),
  setGameState: (gameState) => set({ gameState }),
  updateGameState: (updater) =>
    set((state) => ({ gameState: updater(state.gameState) })),
  setError: (error) => set({ error }),
  setLoading: (loading) => set({ loading }),
  reset: () => set(initialState),
  // B1-2：重连后拉权威 state 补断线期间的推进。与 authoritative.refreshMinigameState
  // 存在模块循环引用（authoritative 引本 store 写回状态），但调用发生在运行时
  //（函数体内），ESM live binding 下安全。
  resubscribe: () => {
    const sessionId = useMinigameStore.getState().currentSession?.sessionId
    if (sessionId) void refreshMinigameState(sessionId)
  },
}))
