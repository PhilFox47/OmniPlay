/** Where an HTML game's localStorage and IndexedDB are kept, in its save folder. */
export const HTML_STORAGE_FILES = {
  local: 'localStorage.json',
  idb: 'indexedDB.json',
} as const

/** A complete native Artemis save-directory snapshot, scoped to one account and game. */
export const ARTEMIS_STORAGE_FILE = 'artemisStorage.json'
export const ARTEMIS_STORAGE_LIMIT = 32 << 20
