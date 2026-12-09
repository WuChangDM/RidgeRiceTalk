export interface SharedDoc {
  id: string
  title: string
  content: string
  creator: string
  ownerId: string
  updatedAt: string
  version: number
}

export interface SharedDocEditorInfo {
  userId: string
  username: string
  joinedAt: string
}

export interface SharedDocVersion {
  id: string
  versionNo: number
  title: string
  content?: string
  editedBy: string
  note?: string
  createdAt: string
}

export interface SharedDocComment {
  id: string
  documentId: string
  parentId?: string
  anchorText: string
  anchorOffset?: number
  anchorLength?: number
  content: string
  createdBy: string
  creator: string
  resolved: boolean
  resolvedBy?: string
  resolvedAt?: string
  createdAt: string
  updatedAt: string
  replies?: SharedDocComment[]
}

export interface DocOpPayload {
  docId?: string
  opType: 'insert' | 'delete'
  position: number
  text: string
  length: number
  version: number
}
