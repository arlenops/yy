export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'installing'
  | 'error'

export interface ClientUpdateStatus {
  currentVersion: string
  latestVersion: string
  minVersion: string
  hasUpdate: boolean
  force: boolean
  releaseNotes: string
  downloadUrl: string
  sha256: string
  totalBytes: number
  downloadedBytes: number
  percent: number
  phase: UpdatePhase
  dismissed: boolean
  downloadedPath: string | null
  error: string | null
  checkedAt: number | null
  platform: string
  arch: string
  actionHint: string | null
}

export interface UpdaterStoreSnapshot {
  readonly status: ClientUpdateStatus
  readonly manualModalOpen: boolean
}

export const INITIAL_STATUS: ClientUpdateStatus = {
  currentVersion: '1.1.1',
  latestVersion: '1.1.1',
  minVersion: '1.0.0',
  hasUpdate: false,
  force: false,
  releaseNotes: '',
  downloadUrl: '',
  sha256: '',
  totalBytes: 0,
  downloadedBytes: 0,
  percent: 0,
  phase: 'idle',
  dismissed: false,
  downloadedPath: null,
  error: null,
  checkedAt: null,
  platform: '',
  arch: '',
  actionHint: null,
}

export interface UpdaterStore {
  getSnapshot(): UpdaterStoreSnapshot
  getInitialSnapshot(): UpdaterStoreSnapshot
  subscribe(listener: () => void): () => void
  setStatus(next: ClientUpdateStatus, manualModalOpen?: boolean): UpdaterStoreSnapshot
  setManualModalOpen(open: boolean): UpdaterStoreSnapshot
  openManualModal(): UpdaterStoreSnapshot
  closeManualModal(): UpdaterStoreSnapshot
}

export function createUpdaterStore(initialStatus: ClientUpdateStatus = INITIAL_STATUS): UpdaterStore {
  const initialSnapshot: UpdaterStoreSnapshot = {
    status: initialStatus,
    manualModalOpen: false,
  }
  let snapshot: UpdaterStoreSnapshot = initialSnapshot
  const listeners = new Set<() => void>()

  const notify = () => {
    for (const fn of listeners) fn()
  }

  const setManualModalOpen = (open: boolean): UpdaterStoreSnapshot => {
    if (open === snapshot.manualModalOpen) return snapshot
    snapshot = { status: snapshot.status, manualModalOpen: open }
    notify()
    return snapshot
  }

  return {
    getSnapshot: () => snapshot,
    getInitialSnapshot: () => initialSnapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    setStatus: (next, manualModalOpen) => {
      snapshot = {
        status: next,
        manualModalOpen: manualModalOpen ?? snapshot.manualModalOpen,
      }
      notify()
      return snapshot
    },
    setManualModalOpen,
    openManualModal: () => setManualModalOpen(true),
    closeManualModal: () => setManualModalOpen(false),
  }
}

export const updaterStore = createUpdaterStore()
