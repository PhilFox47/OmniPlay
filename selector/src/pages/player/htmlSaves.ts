import { queueHtmlSave, uploadHtmlSave } from '../../lib/html-save-queue'
import { ARTEMIS_STORAGE_FILE, HTML_STORAGE_FILES } from '@shared/html'

export interface NativeSaveRequest { id: string; base: number; unanswered?: string }

/** Who and where, read when a snapshot arrives: the player may move to another game. */
export interface HtmlSaveContext {
  userId: number
  gameId: string
  send: (msg: Record<string, unknown>) => void
  onSignedOut: () => void
}

export interface HtmlSaveKeeper {
  /** Keeps a snapshot of the game's whole storage (localStorage, or IndexedDB as 'idb'). */
  store(saveDir: string, kind: string | undefined, data: string, native?: NativeSaveRequest): void
  /** Settles once every snapshot sent so far is kept on this device. */
  kept(): Promise<unknown>
}

/**
 * A sandboxed HTML game's storage, which comes through the player. Each snapshot is kept on this
 * device before the game hears that it is, then uploaded. A stalled upload never delays the next
 * snapshot or its acknowledgement.
 */
export function htmlSaveKeeper(context: () => HtmlSaveContext): HtmlSaveKeeper {
  let write: Promise<unknown> = Promise.resolve()
  let upload: Promise<unknown> = Promise.resolve()
  return {
    store(saveDir, kind, data, native) {
      const { userId, gameId, send, onSignedOut } = context()
      const path = `${saveDir}/${native ? ARTEMIS_STORAGE_FILE : kind === 'idb' ? HTML_STORAGE_FILES.idb : HTML_STORAGE_FILES.local}`
      write = write
        .catch(() => {})
        .then(async () => {
          const entry = await queueHtmlSave(userId, gameId, path, data, native && { base: native.base, unanswered: native.unanswered })
          send({ type: 'renplay:storage-kept', kind, userId, ...(native ? { id: native.id, ok: true } : { data }) })
          upload = upload.catch(() => {})
            .then(async () => {
              const result = await uploadHtmlSave(entry)
              if (native) send({ type: 'renplay:storage-uploaded', kind, id: native.id, userId, ok: true, ...result })
            })
            .catch((error: unknown) => {
              if (native) {
                send({ type: 'renplay:storage-uploaded', kind, id: native.id, userId, ok: false })
                if (error instanceof Error && error.message.startsWith('You were signed out')) onSignedOut()
              } else onSignedOut()
            })
        })
        .catch(() => {
          if (native) send({ type: 'renplay:storage-kept', kind, id: native.id, userId, ok: false })
          else onSignedOut()
        })
    },
    kept: () => write,
  }
}
