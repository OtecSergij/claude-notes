export type NotesMode = 'session' | 'project'

export type NotesFile = { mtimeMs: number | null; text: string }

/**
 * A note is found by its place, not by an id: the file has none, and people
 * edit it by hand. `nth` tells apart identical texts within one session.
 */
export type NotesNoteRef = {
  root: string
  sessionId: string
  text: string
  nth: number
}

/**
 * `load` names the module load whose timer will delete the note: a reload
 * drops that timer, so a row of an earlier load is drawn as a plain note.
 */
export type NotesPending = NotesNoteRef & { id: string; load: string }

/** The one open field: a new note's, or the edit of a note in place. */
export type NotesField = { kind: 'new' } | { kind: 'edit'; ref: NotesNoteRef }

declare module 'claude-code' {
  interface PluginState {
    notes: {
      isOpen: boolean
      mode: NotesMode
      file: Shaped<NotesFile>
      pending: Shaped<NotesPending[]>
      field: Shaped<NotesField | null>
      fieldGen: number
      fillGen: number
      title: string | null
    }
  }
}
