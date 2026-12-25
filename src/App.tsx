import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { save } from "@tauri-apps/plugin-dialog";
import { api } from "./api";
import { normalizeInlineImages } from "./attachments";
import Sidebar from "./components/Sidebar";
import NoteList from "./components/NoteList";
import NotePreview from "./components/NotePreview";
import ContextMenu from "./components/ContextMenu";
import PrintSheet, { type PrintJob } from "./components/PrintSheet";
import SyncDialog from "./components/SyncDialog";
// The two editors are the heaviest dependencies. Textus-style startup budget:
// each is fetched only when its editing view is actually opened, and they are
// never mounted at the same time.
const MarkdownEditor = lazy(() => import("./components/MarkdownEditor"));
const WysiwygEditor = lazy(() => import("./components/WysiwygEditor"));
import type {
  Bootstrap,
  Folder,
  Note,
  NoteSummary,
  OutlineTarget,
  PdfHeading,
  RenderedNote,
  Selection,
  Stats,
  SyncProgress,
  SyncResult,
  SyncStatus,
  Tag,
  ViewMode,
} from "./types";

type SaveStatus = "saved" | "dirty" | "saving";

/** Relative label for the top-bar sync stamp: "just now / 12 minutes ago /
    3 hours ago / Nov 9, 14:20". `lastSyncAt` is epoch milliseconds written by the Rust
    sync engine, and 0 means "never synced". */
function formatSyncStamp(ts: number): string {
  if (!ts) return "Never synced";
  const diff = Date.now() - ts;
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hr ago`;
  const date = new Date(ts);
  return date.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Last-modified stamp for the editor header. Short and unambiguous:
    "Today, 9:05 PM" / "Nov 9, 9:05 PM" / "Nov 9, 2025". */
function formatUpdated(ts: number): string {
  if (!ts) return "—";
  const date = new Date(ts);
  const now = new Date();
  const time = date.toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
  });
  if (date.toDateString() === now.toDateString()) return `Today, ${time}`;
  if (date.getFullYear() === now.getFullYear()) {
    return date.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  }
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

/** One-line milestone for the sidebar ticker. The SQLite-level phases (the
    "apply" plan, connection chatter) only make sense inside the dialog, so they
    are dropped here. */
function tickerLine(progress: SyncProgress): string | null {
  switch (progress.phase) {
    case "apply":
    case "connect":
      return null;
    case "done":
      return progress.message.startsWith("Preview") ? "Preview complete" : "Complete";
    default: {
      const text = progress.message.trim();
      return text || null;
    }
  }
}

/** Closing line for the ticker. The dialog is usually closed during a
    background sync, so the ticker has to carry the counts — above all how many
    notes this run removed, which otherwise had no visible trace at all. */
function tickerSummary(result: SyncResult): string {
  const parts = [`Downloaded ${result.downloaded}`, `Uploaded ${result.uploaded}`];
  const deleted = result.deletedLocal + result.deletedRemote;
  if (deleted > 0) parts.push(`Deleted ${deleted}`);
  if (result.resourcesDown + result.resourcesUp > 0) {
    parts.push(`Attachments ↓${result.resourcesDown} ↑${result.resourcesUp}`);
  }
  if (result.conflicts > 0) parts.push(`Conflicts ${result.conflicts}`);
  return `Sync complete: ${parts.join(" · ")}`;
}

export default function App() {
  const [bootstrap, setBootstrap] = useState<Bootstrap | null>(null);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [notes, setNotes] = useState<NoteSummary[]>([]);
  const [selection, setSelection] = useState<Selection>({ kind: "all" });
  const [activeNote, setActiveNote] = useState<Note | null>(null);
  const [rendered, setRendered] = useState<RenderedNote | null>(null);
  // WYSIWYG is the default view; source mode is the switch's "on" state.
  const [viewMode, setViewMode] = useState<ViewMode>("wysiwyg");
  // 章节大纲抽屉：鼠标移到标题左侧的图标上时滑出，停在图标或大纲区域内
  // 保持显示（点击大纲条目也不收起），移出后延迟一小段时间再收起。
  const [outlineOpen, setOutlineOpen] = useState(false);
  const outlineCloseTimer = useRef<number | null>(null);
  // True while the pointer is inside the drawer. Clicking a heading moves
  // focus to the editor; the drawer must still stay open under the pointer.
  const outlineHovered = useRef(false);
  const openOutline = () => {
    if (outlineCloseTimer.current !== null) {
      window.clearTimeout(outlineCloseTimer.current);
      outlineCloseTimer.current = null;
    }
    setOutlineOpen(true);
  };
  const closeOutlineSoon = (delay = 160) => {
    if (outlineCloseTimer.current !== null) {
      window.clearTimeout(outlineCloseTimer.current);
    }
    outlineCloseTimer.current = window.setTimeout(() => {
      outlineCloseTimer.current = null;
      setOutlineOpen(false);
    }, delay);
  };
  useEffect(
    () => () => {
      if (outlineCloseTimer.current !== null) {
        window.clearTimeout(outlineCloseTimer.current);
      }
    },
    [],
  );
  const [outlineTarget, setOutlineTarget] = useState<OutlineTarget | null>(
    null,
  );
  const outlineNonce = useRef(0);
  const [searchInput, setSearchInput] = useState("");
  const [status, setStatus] = useState<SaveStatus>("saved");
  const [error, setError] = useState<string | null>(null);
  const [showAbout, setShowAbout] = useState(false);
  const [showSync, setShowSync] = useState(false);
  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null);
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncProgress, setSyncProgress] = useState<SyncProgress | null>(null);
  const [syncResult, setSyncResult] = useState<SyncResult | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  // Rolling milestones shown next to the sidebar sync button, e.g.
  // "Fetched items: 1/1. Created local items: 1. Complete".
  const [syncFeed, setSyncFeed] = useState<string[]>([]);
  const lastSyncPhase = useRef("");
  // Armed only by the *startup* sync-status read, consumed exactly once by the
  // effect below. Saving settings later refreshes syncStatus as well, and must
  // not fire a surprise sync.
  const startupSyncWanted = useRef(false);
  // Folder creation used to call window.prompt(), which WebView2 renders as a
  // native dialog titled "tauri.localhost says". Keep it inside the app instead.
  const [folderDraft, setFolderDraft] = useState<{
    parentId: string;
    title: string;
  } | null>(null);

  // Right-click menus: note cards (normal or recycle-bin variants) and the
  // recycle-bin entry under Notebooks. `trash` is captured at click time
  // so a selection change cannot flip the menu's meaning while it is open.
  const [menu, setMenu] = useState<{
    note: NoteSummary;
    x: number;
    y: number;
    trash: boolean;
  } | null>(null);
  const [trashMenu, setTrashMenu] = useState<{ x: number; y: number } | null>(
    null,
  );
  const [pendingDelete, setPendingDelete] = useState<NoteSummary | null>(null);
  const [pendingPurge, setPendingPurge] = useState<
    | { kind: "note"; note: NoteSummary }
    | { kind: "all"; count: number }
    | null
  >(null);
  const [printJob, setPrintJob] = useState<PrintJob | null>(null);
  const [pdfBusy, setPdfBusy] = useState(false);
  // Non-error feedback ("Exported PDF …"); the `error` toast stays reserved for
  // things that actually went wrong.
  const [notice, setNotice] = useState<string | null>(null);
  const printReady = useRef<(() => void) | null>(null);
  // Filled in by the print sheet: the note's headings, in document order, for
  // the PDF's bookmark tree.
  const printHeadings = useRef<PdfHeading[]>([]);

  // Re-render once a minute so "12 min ago" stays truthful without polling the
  // backend. Only runs while a timestamp actually exists.
  const [, setClockTick] = useState(0);
  useEffect(() => {
    if (!syncStatus?.lastSyncAt) return;
    const timer = window.setInterval(() => setClockTick((n) => n + 1), 60_000);
    return () => window.clearInterval(timer);
  }, [syncStatus?.lastSyncAt]);

  const searchRef = useRef<HTMLInputElement>(null);
  const activeRef = useRef<Note | null>(null);
  const dirtyRef = useRef(false);
  const saveTimer = useRef<number | null>(null);
  const renderTimer = useRef<number | null>(null);
  const noticeTimer = useRef<number | null>(null);

  /** Non-error feedback toast. It is anchored at the bottom right (styles.css). */
  const showNotice = useCallback((message: string, ms = 4000) => {
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    setNotice(message);
    noticeTimer.current = window.setTimeout(() => setNotice(null), ms);
  }, []);

  /** Blank the editor when entering/leaving the bin: a live note must not stay
      mounted behind the read-only preview, and vice versa. */
  const clearEditor = useCallback(() => {
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    dirtyRef.current = false;
    activeRef.current = null;
    setActiveNote(null);
    setRendered(null);
    setStatus("saved");
  }, []);

  const refreshNotes = useCallback(async () => {
    // Search results are managed by the search effect; never clobber them.
    if (selection.kind === "search") return;
    try {
      let list: NoteSummary[];
      if (selection.kind === "trash") {
        list = await api.listTrashNotes();
      } else if (selection.kind === "folder") {
        list = await api.listNotes({ folderId: selection.id });
      } else if (selection.kind === "tag") {
        list = await api.listNotes({ tagId: selection.id });
      } else {
        list = await api.listNotes({});
      }
      setNotes(list);
    } catch (e) {
      setError(String(e));
    }
  }, [selection]);

  const loadShell = useCallback(async () => {
    const [nextFolders, nextTags, nextStats] = await Promise.all([
      api.listFolders(),
      api.listTags(),
      api.getStats(),
    ]);
    setFolders(nextFolders);
    setTags(nextTags);
    setStats(nextStats);
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        const result = await api.bootstrap();
        setBootstrap(result);
        if (result.ok) {
          await loadShell();
          await refreshNotes();
        }
        void api
          .syncStatus()
          .then((next) => {
            setSyncStatus(next);
            // A configured target means a sync is possible right now, so the
            // app should refresh itself instead of waiting for the interval
            // timer or a manual click.
            if (next.configured) startupSyncWanted.current = true;
          })
          .catch(() => {});
      } catch (e) {
        setError(String(e));
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (bootstrap?.ok && selection.kind !== "search") void refreshNotes();
  }, [selection, bootstrap?.ok, refreshNotes]);

  useEffect(() => {
    if (!bootstrap?.ok) return;
    const query = searchInput.trim();
    const timer = window.setTimeout(() => {
      if (!query) {
        if (selection.kind === "search") setSelection({ kind: "all" });
        else void refreshNotes();
        return;
      }
      // Search leaves the bin; a deleted note must not stay open in an editable
      // editor that has since become a normal (wysiwyg/source) view.
      if (selection.kind === "trash") void flushSave().then(clearEditor);
      api
        .searchNotes(query)
        .then((hits) => {
          setNotes(hits);
          setSelection({ kind: "search", query });
        })
        .catch((e) => setError(String(e)));
    }, 220);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchInput, bootstrap?.ok]);

  // Writes are serialised through this chain. Without it, clicking note B and
  // straight back to A let the second `openNote` read the database while A's
  // write was still in flight: the editor got the pre-edit body, `dirty` was
  // already false, and the next keystroke saved that stale body back — the edit
  // silently vanished. `flushSave` now returns the pending write when there is
  // nothing new to save, so `openNote` only reads after it landed.
  const saveChain = useRef<Promise<void>>(Promise.resolve());

  const flushSave = useCallback(
    async (explicit?: Note) => {
      const note = explicit ?? activeRef.current;
      if (!note || !dirtyRef.current) return saveChain.current;
      // Snapshot now: `activeRef` may move on to another note before the write
      // runs, and the debounce timer passes its own (newer) snapshot in.
      const snapshot = { id: note.id, title: note.title, body: note.body };
      dirtyRef.current = false;
      setStatus("saving");
      const write = saveChain.current.then(async () => {
        try {
          // Last line of defence: notes written before the resource pipeline
          // existed may still carry an inline `data:image/...;base64` image.
          // Convert it to a real resource so the sync engine has a blob to
          // upload. Normal inserts never hit this path (no `data:image` text).
          const body = await normalizeInlineImages(snapshot.body);
          await api.saveNote(snapshot.id, snapshot.title, body);
          // Only mirror the rewritten body back into the draft when no newer
          // edit arrived while the conversion was in flight.
          if (activeRef.current?.id === snapshot.id) {
            activeRef.current = {
              ...activeRef.current,
              ...(body !== snapshot.body && activeRef.current.body === snapshot.body
                ? { body }
                : {}),
              updatedTime: Date.now(),
            };
            setActiveNote(activeRef.current);
          }
          setStatus("saved");
          await refreshNotes();
        } catch (e) {
          dirtyRef.current = true;
          setStatus("dirty");
          setError(String(e));
        }
      });
      saveChain.current = write;
      await write;
    },
    [refreshNotes],
  );

  // A note switch is two async round-trips; the second click must win even if
  // the first one resolves last.
  const openTicket = useRef(0);

  const openNote = useCallback(
    async (id: string) => {
      const ticket = ++openTicket.current;
      // Never read before the previous note's edit has been written.
      await flushSave();
      try {
        const [note, html] = await Promise.all([
          api.getNote(id),
          api.renderNote(id),
        ]);
        if (ticket !== openTicket.current) return;
        activeRef.current = note;
        setActiveNote(note);
        setRendered(html);
        dirtyRef.current = false;
        setStatus("saved");
        setError(null);
      } catch (e) {
        setError(String(e));
      }
    },
    [flushSave],
  );

  /** A note in the recycle bin is read-only: one IPC call returns both the
      metadata for the header and the rendered HTML for the preview pane. */
  const openTrashNote = useCallback(
    async (id: string) => {
      const ticket = ++openTicket.current;
      // Never read before the previously open note's edit has been written.
      await flushSave();
      try {
        const detail = await api.getTrashNote(id);
        if (ticket !== openTicket.current) return;
        // `activeRef` stays null so no save path can ever write to a deleted
        // note; `activeNote` is used only for the (disabled) title and highlight.
        activeRef.current = null;
        dirtyRef.current = false;
        setActiveNote(detail.note);
        setRendered(detail.rendered);
        setStatus("saved");
        setError(null);
      } catch (e) {
        setError(String(e));
      }
    },
    [flushSave],
  );

  const onDraftChange = (patch: Partial<Pick<Note, "title" | "body">>) => {
    const current = activeRef.current;
    if (!current) return;
    const next = { ...current, ...patch };
    activeRef.current = next;
    setActiveNote(next);
    dirtyRef.current = true;
    setStatus("dirty");

    if (renderTimer.current) window.clearTimeout(renderTimer.current);
    if (patch.body !== undefined) {
      renderTimer.current = window.setTimeout(() => {
        void api.renderMarkdown(next.body).then(setRendered).catch(() => {});
      }, 160);
    }
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => void flushSave(next), 900);
  };

  /** Drag-and-drop move: a note card dropped on a notebook in the sidebar. */
  const moveNoteToFolder = useCallback(
    async (noteId: string, folderId: string) => {
      try {
        const moved = await api.moveNote(noteId, folderId);
        if (activeRef.current?.id === noteId) {
          activeRef.current = {
            ...activeRef.current,
            parentId: moved.parentId,
            updatedTime: moved.updatedTime,
          };
          setActiveNote(activeRef.current);
        }
        await loadShell();
        if (selection.kind !== "search") await refreshNotes();
      } catch (e) {
        setError(String(e));
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [loadShell, refreshNotes, selection.kind],
  );

  /** Context menu → Delete: soft-delete, same tombstone flow as Joplin itself. */
  const deleteNote = useCallback(
    async (target: NoteSummary) => {
      // Neighbours are captured before the list is reloaded: after the delete
      // the editor should land on the next note instead of going blank.
      const before = notes;
      const at = before.findIndex((n) => n.id === target.id);
      const wasActive = activeRef.current?.id === target.id;
      try {
        await api.deleteNote(target.id);
        if (wasActive) {
          if (saveTimer.current) window.clearTimeout(saveTimer.current);
          dirtyRef.current = false;
          activeRef.current = null;
          setActiveNote(null);
          setRendered(null);
          setStatus("saved");
        }
        await loadShell();
        if (selection.kind === "search" && searchInput.trim()) {
          setNotes(await api.searchNotes(searchInput.trim()));
        } else {
          await refreshNotes();
        }
        if (wasActive) {
          const neighbour = before[at + 1] ?? before[at - 1];
          if (neighbour && neighbour.id !== target.id) await openNote(neighbour.id);
        }
        showNotice("Note moved to Trash");
      } catch (e) {
        setError(String(e));
      }
    },
    [
      notes,
      selection,
      searchInput,
      loadShell,
      refreshNotes,
      openNote,
      showNotice,
    ],
  );

  /** Trash → Restore note. The backend clears the tombstone and the queued
      remote deletion; here we only refresh the lists and the bin badge. */
  const restoreNote = useCallback(
    async (target: NoteSummary) => {
      try {
        await api.restoreNote(target.id);
        if (activeNote?.id === target.id) clearEditor();
        await loadShell();
        if (selection.kind === "search" && searchInput.trim()) {
          setNotes(await api.searchNotes(searchInput.trim()));
        } else {
          await refreshNotes();
        }
        showNotice(`Restored note "${target.title || "Untitled note"}"`);
      } catch (e) {
        setError(String(e));
      }
    },
    [
      activeNote?.id,
      clearEditor,
      loadShell,
      selection.kind,
      searchInput,
      refreshNotes,
      showNotice,
    ],
  );

  /** Confirmation for permanently deleting a note or emptying Trash. Both are irreversible and both
      queue the remote deletion so WebDAV drops the `.md` on the next sync. */
  const confirmPurge = useCallback(async () => {
    const pending = pendingPurge;
    if (!pending) return;
    setPendingPurge(null);
    try {
      let count = 0;
      let purgedId: string | null = null;
      if (pending.kind === "note") {
        await api.permanentlyDeleteNote(pending.note.id);
        purgedId = pending.note.id;
        count = 1;
      } else {
        count = await api.emptyTrash();
      }
      if (
        selection.kind === "trash" &&
        (pending.kind === "all" || activeNote?.id === purgedId)
      ) {
        clearEditor();
      }
      await loadShell();
      await refreshNotes();
      showNotice(
        pending.kind === "all"
          ? `Trash emptied (${count} note(s))`
          : `Permanently deleted "${pending.note.title || "Untitled note"}"`,
      );
    } catch (e) {
      setError(String(e));
    }
  }, [
    pendingPurge,
    selection.kind,
    activeNote?.id,
    clearEditor,
    loadShell,
    refreshNotes,
    showNotice,
  ]);

  /** Context menu → Export as PDF.
   *
   * WebView2 prints the DOM, so the order matters: put the note on a print-only
   * sheet, wait for fonts and attachments to settle, then let Rust write the
   * file. `pdfBusy` keeps the rest of the UI out of the way meanwhile.
   */
  const exportPdf = useCallback(
    async (target: NoteSummary) => {
      if (pdfBusy) return;
      setPdfBusy(true);
      printHeadings.current = [];
      try {
        // The PDF is built from the database copy, so pending edits have to land
        // first — otherwise the export silently omits the last keystrokes.
        await flushSave();
        const note = await api.getNote(target.id);
        const name =
          (note.title || "Untitled note").replace(/[\\/:*?"<>|]/g, "_").trim() ||
          "Untitled note";
        const path = await save({
          title: "Export as PDF",
          defaultPath: `${name}.pdf`,
          filters: [{ name: "PDF document", extensions: ["pdf"] }],
        });
        if (!path) return;
        const html = await api.renderNote(note.id);
        const ready = new Promise<void>((resolve) => {
          printReady.current = resolve;
        });
        setPrintJob({
          title: note.title,
          folder: folders.find((f) => f.id === note.parentId)?.title ?? "",
          updatedLabel: formatUpdated(note.updatedTime),
          tags: note.tags,
          html: html.html,
        });
        // The sheet signals readiness itself; the race keeps a broken
        // attachment from stalling the export indefinitely.
        await Promise.race([
          ready,
          new Promise((resolve) => window.setTimeout(resolve, 4000)),
        ]);
        // WKWebView's createPDF only captures the rect it is given; the default
        // is the visible viewport and would cut a long note off at one screen.
        // `pdf-capture` pins the sheet to the paper width (styles.css), so the
        // measured scroll size is the whole document. WebView2 prints in
        // @media print and ignores these screen-only rules.
        document.body.classList.add("pdf-capture");
        // Narrowing the sheet reflows the note (images, tables, line wrapping).
        // Let WebKit paint that layout before measuring, otherwise the capture
        // rect can be a few lines short of the real content.
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        );
        const sheet = document.querySelector<HTMLElement>(".print-sheet");
        const width = sheet?.scrollWidth ?? 0;
        const height = sheet?.scrollHeight ?? 0;
        if (!width || !height) throw new Error("Could not determine the PDF export area size");
        await api.exportNotePdf(path, printHeadings.current, { width, height });
        if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
        setNotice(`Exported PDF: ${path}`);
        noticeTimer.current = window.setTimeout(() => setNotice(null), 6000);
      } catch (e) {
        setError(String(e));
      } finally {
        document.body.classList.remove("pdf-capture");
        printReady.current = null;
        setPrintJob(null);
        setPdfBusy(false);
      }
    },
    [pdfBusy, folders, flushSave],
  );

  const handlePrintReady = useCallback((headings: PdfHeading[]) => {
    printHeadings.current = headings;
    printReady.current?.();
  }, []);

  // While a PDF is being written the window shows only the print sheet; the
  // class is what swaps `.app-shell` out (see `.print-sheet` in styles.css).
  useEffect(() => {
    document.body.classList.toggle("printing", printJob !== null);
    return () => document.body.classList.remove("printing");
  }, [printJob]);

  const newNote = useCallback(async () => {
    if (!bootstrap?.ok) return;
    await flushSave();
    let folderId = selection.kind === "folder" ? selection.id : "";
    if (!folderId) folderId = folders[0]?.id ?? "";
    if (!folderId) {
      setError("Create a notebook first");
      return;
    }
    try {
      const note = await api.createNote(folderId, "Untitled note");
      if (selection.kind === "trash") {
        // A new note belongs to a real notebook, so leave the bin first —
        // otherwise the freshly created note would not be visible anywhere.
        setSelection({ kind: "all" });
        setSearchInput("");
        setNotes(await api.listNotes({}));
      } else if (selection.kind === "search") {
        setSearchInput("");
        setSelection({ kind: "all" });
        setNotes(await api.listNotes({}));
      } else {
        await refreshNotes();
      }
      await loadShell();
      await openNote(note.id);
    } catch (e) {
      setError(String(e));
    }
  }, [bootstrap?.ok, selection, folders, flushSave, loadShell, refreshNotes, openNote]);

  const newFolder = (parentId: string) => {
    setFolderDraft({ parentId, title: "" });
  };

  const createFolder = async () => {
    const draft = folderDraft;
    const title = draft?.title.trim();
    if (!draft || !title) return;
    setFolderDraft(null);
    try {
      await api.createFolder(title, draft.parentId);
      await loadShell();
    } catch (e) {
      setError(String(e));
    }
  };

  const runSync = useCallback(
    async (dryRun: boolean) => {
      if (syncBusy) return;
      setSyncBusy(true);
      setSyncResult(null);
      setSyncError(null);
      setSyncProgress(null);
      setSyncFeed([]);
      lastSyncPhase.current = "";
      try {
        const result = dryRun ? await api.syncPreview() : await api.syncRun();
        setSyncResult(result);
        if (!dryRun) {
          await loadShell();
          await refreshNotes();
          setSyncStatus(await api.syncStatus());
        }
      } catch (e) {
        setSyncError(String(e));
        setSyncFeed((prev) => [...prev, "Sync failed"].slice(-3));
      } finally {
        setSyncBusy(false);
      }
    },
    [syncBusy, loadShell, refreshNotes],
  );

  /** Sidebar sync button: runs right away in the background. Without saved
      WebDAV settings there is nothing to sync, so open the settings instead. */
  const syncFromSidebar = useCallback(() => {
    if (syncBusy) return;
    if (!syncStatus?.configured) {
      setShowSync(true);
      return;
    }
    void runSync(false);
  }, [syncBusy, syncStatus?.configured, runSync]);

  // Native menu events. Subscribe once and route through a ref so the handler
  // always sees fresh state without re-subscribing on every render.
  const menuHandlerRef = useRef<(id: string) => void>(() => {});
  menuHandlerRef.current = (id: string) => {
    switch (id) {
      case "file_new_note":
        void newNote();
        break;
      case "file_quit":
        void api.appQuit();
        break;
      case "view_source":
        setViewMode("source");
        break;
      case "view_wysiwyg":
        setViewMode("wysiwyg");
        break;
      case "tools_sync_now":
        setShowSync(true);
        void runSync(false);
        break;
      case "tools_sync_preview":
        setShowSync(true);
        void runSync(true);
        break;
      case "tools_sync_settings":
        setShowSync(true);
        break;
      case "help_about":
        setShowAbout(true);
        break;
    }
  };

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    void listen<string>("menu://action", (event) =>
      menuHandlerRef.current(event.payload),
    ).then((fn) => {
      unlisten = fn;
    });
    return () => unlisten?.();
  }, []);

  useEffect(() => {
    let progress: (() => void) | null = null;
    let done: (() => void) | null = null;
    void listen<SyncProgress>("sync://progress", (event) => {
      setSyncProgress(event.payload);
      const line = tickerLine(event.payload);
      if (!line) return;
      // Repeated updates inside one phase replace that line instead of piling
      // up; the ticker keeps the last three milestones of this run.
      const samePhase = lastSyncPhase.current === event.payload.phase;
      lastSyncPhase.current = event.payload.phase;
      setSyncFeed((prev) =>
        (samePhase ? [...prev.slice(0, -1), line] : [...prev, line]).slice(-3),
      );
    }).then((fn) => {
      progress = fn;
    });
    void listen<SyncResult>("sync://done", (event) => {
      setSyncResult(event.payload);
      setSyncFeed((prev) => [...prev, tickerSummary(event.payload)].slice(-3));
    }).then((fn) => {
      done = fn;
    });
    return () => {
      progress?.();
      done?.();
    };
  }, []);

  // Startup sync: once the shell is up and the startup read says a target is
  // configured, do what one click on the sidebar button does. Runs at most
  // once per launch, independent of the interval-based auto sync below.
  useEffect(() => {
    if (!startupSyncWanted.current) return;
    if (!bootstrap?.ok || !syncStatus || syncBusy) return;
    startupSyncWanted.current = false;
    if (syncStatus.configured) void runSync(false);
  }, [bootstrap?.ok, syncStatus, syncBusy, runSync]);

  useEffect(() => {
    if (!syncStatus?.autoSync || !syncStatus.configured) return;
    const ms = Math.max(1, syncStatus.intervalMinutes) * 60_000;
    const id = window.setInterval(() => {
      if (!syncBusy) void runSync(false);
    }, ms);
    return () => window.clearInterval(id);
  }, [syncStatus, syncBusy, runSync]);

  // Keyboard shortcuts. Re-bound each render so handlers always see fresh state.
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      // DevTools before the modifier check: F12 carries no modifier, and
      // Ctrl+Shift+I mirrors the browser (and Electron's default).
      if (
        event.key === "F12" ||
        (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === "i")
      ) {
        event.preventDefault();
        void api.openDevtools();
        return;
      }
      const mod = event.ctrlKey || event.metaKey;
      if (!mod) return;
      const key = event.key.toLowerCase();
      if (key === "s") {
        // Same action as the sidebar's sync button, but write the open note
        // first: a sync pushes the local database, so unsaved edits would be
        // left behind (or worse, conflict with the pushed copy).
        event.preventDefault();
        void flushSave().then(() => syncFromSidebar());
      } else if (key === "n") {
        event.preventDefault();
        void newNote();
      } else if (key === "f") {
        event.preventDefault();
        searchRef.current?.focus();
      } else if (key === "e" && !trashMode) {
        event.preventDefault();
        setViewMode((mode) => (mode === "source" ? "wysiwyg" : "source"));
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  });

  useEffect(() => {
    const handler = () => void flushSave();
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [flushSave]);

  // The note list header no longer repeats the current section name, so the
  // editor header carries the note's own provenance instead.
  const activeFolder = activeNote
    ? folders.find((f) => f.id === activeNote.parentId)
    : undefined;
  const trashMode = selection.kind === "trash";

  if (!bootstrap) {
    return <div className="loading-screen">Loading Joplin library…</div>;
  }

  if (!bootstrap.ok) {
    return (
      <div className="setup-screen">
        <div className="setup-card">
          <div className="setup-logo"><img src="/app-icon.svg" alt="Joplin RS" /></div>
          <h1>Joplin RS</h1>
          <p>Could not open the local notebook library.</p>
          <code>{bootstrap.error ?? "Unknown error"}</code>
          <p className="setup-hint">
            Data directory:
            <br />
            <code>{bootstrap.dataDir}</code>
          </p>
          <p className="setup-note">
            This app reads data only from WebDAV and automatically recreates an empty local library.
            If the directory is in use or is not writable, check permissions and try again.
          </p>
          <div className="setup-actions">
            <button
              className="primary-btn"
              onClick={() => window.location.reload()}
            >
              Reload
            </button>
            <button className="ghost-btn" onClick={() => void api.appQuit()}>
              Quit
            </button>
          </div>
        </div>
      </div>
    );
  }

  // A brand-new (or manually cleared) data directory is empty by design:
  // nothing is imported from any local Joplin profile, the library is filled
  // by the first WebDAV sync.
  if (stats && stats.notes === 0 && stats.folders === 0) {
    return (
      <div className="setup-screen">
        <div className="setup-card">
          <div className="setup-logo"><img src="/app-icon.svg" alt="Joplin RS" /></div>
          <h1>Joplin RS</h1>
          <p>The local library is empty. This app reads data only from WebDAV. Configure sync to download your notes and attachments.</p>
          <ol className="setup-steps">
            <li>Enter your WebDAV URL, username, and password</li>
            <li>Test the connection</li>
            <li>Sync now to download your notes</li>
          </ol>
          <div className="setup-actions">
            <button className="primary-btn" onClick={() => setShowSync(true)}>
              Configure WebDAV sync
            </button>
          </div>
          <p className="setup-note">
            Data directory: <code>{bootstrap.dataDir}</code>
          </p>
        </div>

        {showSync && (
          <SyncDialog
            onClose={() => setShowSync(false)}
            onSaved={() => {
              void api.syncStatus().then(setSyncStatus).catch(() => {});
            }}
            onSync={(dryRun) => void runSync(dryRun)}
            busy={syncBusy}
            progress={syncProgress}
            result={syncResult}
            error={syncError}
          />
        )}

        {error && (
          <div className="toast" onClick={() => setError(null)}>
            <span>⚠ {error}</span>
            <button>×</button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="app-shell">
      <div className="main-row">
        <Sidebar
          folders={folders}
          tags={tags}
          selection={selection}
          totalNotes={stats?.notes ?? 0}
          trashCount={stats?.trashNotes ?? 0}
          onTrashContext={(x, y) => setTrashMenu({ x, y })}
          syncConfigured={Boolean(syncStatus?.configured)}
          syncBusy={syncBusy}
          syncTitle={
            syncStatus?.lastSyncAt
              ? `Last sync: ${new Date(syncStatus.lastSyncAt).toLocaleString("en-US")}`
              : "Never synced successfully"
          }
          onOpenSync={() => setShowSync(true)}
          onSyncNow={syncFromSidebar}
          syncFeed={syncFeed.join(" · ")}
          onSelect={(next) => {
            if (next.kind !== "search") setSearchInput("");
            // Entering or leaving the bin swaps an editable editor for a
            // read-only preview, so the open note must be closed (after any
            // pending write has landed) instead of being carried over.
            if ((next.kind === "trash") !== trashMode) {
              void flushSave().then(clearEditor);
            }
            setSelection(next);
          }}
          onNewFolder={(id) => void newFolder(id)}
          onMoveNote={(noteId, folderId) =>
            void moveNoteToFolder(noteId, folderId)
          }
        />

        <NoteList
          notes={notes}
          activeId={activeNote?.id ?? null}
          contextId={menu?.note.id ?? null}
          trash={trashMode}
          canCreate={!trashMode}
          searchValue={searchInput}
          searchRef={searchRef}
          onSearchChange={setSearchInput}
          onSelect={(id) =>
            trashMode ? void openTrashNote(id) : void openNote(id)
          }
          onNew={() => void newNote()}
          onCardContext={(note, x, y) =>
            setMenu({ note, x, y, trash: trashMode })
          }
        />

        <main className="workspace">
          <div className="editor-header">
            <div className="title-row">
              <input
                className="title-input"
                value={activeNote?.title ?? ""}
                placeholder="Untitled note"
                disabled={!activeNote || trashMode}
                onChange={(e) => onDraftChange({ title: e.target.value })}
              />
              {activeNote && (
                <div
                  className="title-meta"
                  title={
                    activeNote.updatedTime
                      ? `Last updated: ${new Date(
                          activeNote.updatedTime,
                        ).toLocaleString("en-US")}`
                      : undefined
                  }
                >
                  {trashMode && (
                    <>
                      <span className="trash-badge">🗑︎ Trash · Read-only</span>
                      <span className="title-meta-sep">·</span>
                    </>
                  )}
                  <span className="title-folder">
                    <span className="title-folder-icon" aria-hidden="true">
                      📖
                    </span>
                    {activeFolder?.title || "No notebook"}
                  </span>
                  <span className="title-meta-sep">·</span>
                  <span>Updated {formatUpdated(activeNote.updatedTime)}</span>
                </div>
              )}
              {/* The view switch rides on the title row: a whole extra row for
                  one 36px pill wasted too much vertical space. In the bin the
                  note is read-only, so there is no mode to switch to. */}
              {!trashMode && (
                <div className="mode-toggle">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={viewMode === "source"}
                    aria-label="Source mode"
                    title="Toggle with Ctrl+E (off = WYSIWYG mode)"
                    className="switch"
                    onClick={() =>
                      setViewMode(viewMode === "source" ? "wysiwyg" : "source")
                    }
                  >
                    <span className="knob" />
                  </button>
                  <span className="mode-toggle-label">Source mode</span>
                </div>
              )}
            </div>
            {activeNote && activeNote.tags.length > 0 && (
              <div className="meta-line">
                <span className="tag-line">
                  {activeNote.tags.map((t) => `#${t}`).join("  ")}
                </span>
              </div>
            )}
          </div>

          {activeNote && (
            <aside
              className={`editor-outline ${outlineOpen ? "open" : ""}`}
              aria-label="Note outline"
              aria-hidden={!outlineOpen}
              onMouseEnter={() => {
                outlineHovered.current = true;
                openOutline();
              }}
              onMouseLeave={() => {
                outlineHovered.current = false;
                closeOutlineSoon(80);
              }}
              onFocus={openOutline}
              onBlur={(e) => {
                if (
                  !outlineHovered.current &&
                  !e.currentTarget.contains(e.relatedTarget as Node | null)
                ) {
                  closeOutlineSoon();
                }
              }}
            >
              <div className="editor-outline-title">Outline</div>
              {rendered?.outline.length ? (
                <div className="editor-outline-list">
                  {rendered.outline.map((item, index) => (
                    <button
                      key={item.anchor}
                      type="button"
                      className={`editor-outline-item level-${item.level}`}
                      title={item.text}
                      onClick={() => {
                        if (trashMode) {
                          document
                            .querySelector(`.preview-pane [id="${item.anchor}"]`)
                            ?.scrollIntoView({
                              behavior: "smooth",
                              block: "start",
                            });
                          return;
                        }
                        outlineNonce.current += 1;
                        setOutlineTarget({
                          index,
                          anchor: item.anchor,
                          nonce: outlineNonce.current,
                        });
                      }}
                    >
                      {item.text || "(Untitled)"}
                    </button>
                  ))}
                </div>
              ) : (
                <div className="editor-outline-empty">This note has no headings</div>
              )}
            </aside>
          )}

          <div
            className={`editor-body ${
              trashMode ? "mode-preview" : `mode-${viewMode}`
            }`}
          >
            {/* Outline trigger floats at the top-left of the note body. The
                drawer opens from that same corner and covers the icon, so it
                reads as the icon expanding into the panel. */}
            {activeNote && (
              <button
                type="button"
                className={`outline-toggle ${outlineOpen ? "active" : ""}`}
                aria-expanded={outlineOpen}
                aria-label="Note outline"
                title="Note outline"
                onMouseEnter={openOutline}
                onMouseLeave={() => closeOutlineSoon()}
                onFocus={openOutline}
                onBlur={() => {
                  if (!outlineHovered.current) closeOutlineSoon();
                }}
                onClick={openOutline}
              >
                <svg
                  viewBox="0 0 16 16"
                  width="15"
                  height="15"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <rect x="1.9" y="2.4" width="12.2" height="11.2" rx="2.6" />
                  <path d="M5.1 5.4v5.2" />
                </svg>
              </button>
            )}
            {trashMode && (
              <div className="pane preview-pane">
                <NotePreview
                  rendered={rendered}
                  onOpenNote={(id) => void openNote(id)}
                />
              </div>
            )}
            {!trashMode && activeNote && viewMode === "source" && (
              <div className="pane source-pane">
                <Suspense
                  fallback={<div className="pane-loading">Loading editor…</div>}
                >
                  <MarkdownEditor
                    key={activeNote.id}
                    value={activeNote.body}
                    outlineTarget={outlineTarget}
                    onChange={(body) => onDraftChange({ body })}
                    onError={setError}
                  />
                </Suspense>
              </div>
            )}
            {!trashMode && activeNote && viewMode === "wysiwyg" && (
              <div className="pane wysiwyg-pane">
                <Suspense
                  fallback={<div className="pane-loading">Loading editor…</div>}
                >
                  <WysiwygEditor
                    key={activeNote.id}
                    value={activeNote.body}
                    outlineTarget={outlineTarget}
                    onChange={(body) => onDraftChange({ body })}
                    onOpenNote={(id) => void openNote(id)}
                    onFallback={() => setViewMode("source")}
                    onError={setError}
                  />
                </Suspense>
              </div>
            )}
          </div>

          <footer className="status-bar">
            <span className={`save-dot ${status}`} />
            <span>
              {status === "saving"
                ? "Saving…"
                : status === "dirty"
                  ? "Unsaved"
                  : trashMode
                    ? "Read-only"
                    : "Saved"}
            </span>
            <span className="status-sep">·</span>
            <span>{rendered?.wordCount ?? 0} words</span>
            <span className="status-sep">·</span>
            <span>{rendered?.charCount ?? 0} characters</span>
            <span className="spacer" />
            <span
              className="status-sync"
              title={
                syncStatus?.lastSyncAt
                  ? `Last sync: ${new Date(syncStatus.lastSyncAt).toLocaleString("en-US")}`
                  : "Never synced successfully"
              }
            >
              {syncBusy
                ? "Syncing…"
                : syncStatus?.lastSyncAt
                  ? `Last sync ${formatSyncStamp(syncStatus.lastSyncAt)}`
                  : "Never synced"}
            </span>
            <span className="status-sep">·</span>
            <span className="status-version" title="App version">
              v{bootstrap?.version ?? "—"}
            </span>
          </footer>
        </main>
      </div>

      {showSync && (
        <SyncDialog
          onClose={() => setShowSync(false)}
          onSaved={() => {
            void api.syncStatus().then(setSyncStatus).catch(() => {});
          }}
          onSync={(dryRun) => void runSync(dryRun)}
          busy={syncBusy}
          progress={syncProgress}
          result={syncResult}
          error={syncError}
        />
      )}

      {error && (
        <div className="toast" onClick={() => setError(null)}>
          <span>⚠ {error}</span>
          <button>×</button>
        </div>
      )}

      {notice && (
        <div className="toast toast-ok" onClick={() => setNotice(null)}>
          <span>✓ {notice}</span>
          <button>×</button>
        </div>
      )}

      {showAbout && (
        <div className="modal-backdrop" onClick={() => setShowAbout(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h2>About Joplin RS</h2>
            <p>
              A Joplin client rewritten with Rust and Tauri 2. Data storage, Markdown
              rendering, full-text search, and attachment reading are handled in Rust;
              the WebView is used only for display and input.
            </p>
            <dl>
              <dt>Data source</dt>
              <dd>WebDAV (only source)</dd>
              <dt>Data directory</dt>
              <dd>{stats?.dataDir}</dd>
              <dt>Database</dt>
              <dd>{stats?.workDb}</dd>
              <dt>Database size</dt>
              <dd>{((stats?.workDbBytes ?? 0) / 1024 / 1024).toFixed(2)} MB</dd>
              <dt>Contents</dt>
              <dd>
                {stats?.notes} notes · {stats?.folders} notebooks ·{" "}
                {stats?.resources} attachments
              </dd>
              <dt>Last sync</dt>
              <dd>
                {syncStatus?.lastSyncAt
                  ? new Date(syncStatus.lastSyncAt).toLocaleString("en-US")
                  : "Never synced"}
              </dd>
            </dl>
            <p className="modal-hint">
              Shortcuts: Ctrl+N New · Ctrl+S Save and sync · Ctrl+F Search · Ctrl+E Toggle source/WYSIWYG
              <br />
              Right-click a note: Export as PDF · Delete note
              <br />
              Trash: Right-click a note to restore or permanently delete it; right-click Trash to empty it
            </p>
            <button className="primary-btn" onClick={() => setShowAbout(false)}>
              Close
            </button>
          </div>
        </div>
      )}

      {folderDraft && (
        <div
          className="modal-backdrop"
          onClick={() => setFolderDraft(null)}
        >
          <form
            className="modal prompt-dialog"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              void createFolder();
            }}
          >
            <h2>New notebook</h2>
            <input
              className="prompt-input"
              autoFocus
              value={folderDraft.title}
              placeholder="Notebook name"
              onChange={(e) =>
                setFolderDraft({ ...folderDraft, title: e.target.value })
              }
              onKeyDown={(e) => {
                if (e.key === "Escape") setFolderDraft(null);
              }}
            />
            <div className="prompt-actions">
              <button
                type="button"
                className="ghost-btn"
                onClick={() => setFolderDraft(null)}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="primary-btn"
                disabled={!folderDraft.title.trim()}
              >
                Create
              </button>
            </div>
          </form>
        </div>
      )}

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={
            menu.trash
              ? [
                  {
                    label: "Restore note",
                    icon: "↩",
                    onSelect: () => void restoreNote(menu.note),
                  },
                  {
                    label: "Delete note permanently",
                    icon: "🗑",
                    danger: true,
                    onSelect: () =>
                      setPendingPurge({ kind: "note", note: menu.note }),
                  },
                ]
              : [
                  {
                    label: "Export as PDF",
                    icon: "⤓",
                    onSelect: () => void exportPdf(menu.note),
                  },
                  {
                    label: "Move to Trash",
                    icon: "🗑",
                    danger: true,
                    onSelect: () => setPendingDelete(menu.note),
                  },
                ]
          }
        />
      )}

      {trashMenu && (
        <ContextMenu
          x={trashMenu.x}
          y={trashMenu.y}
          onClose={() => setTrashMenu(null)}
          items={[
            {
              label: "Empty Trash",
              icon: "🗑︎",
              danger: true,
              onSelect: () => {
                const count = stats?.trashNotes ?? 0;
                if (count === 0) {
                  showNotice("Trash is already empty");
                  return;
                }
                setPendingPurge({ kind: "all", count });
              },
            },
          ]}
        />
      )}

      {pendingDelete && (
        <div className="modal-backdrop" onClick={() => setPendingDelete(null)}>
          <div
            className="modal confirm-dialog"
            onClick={(e) => e.stopPropagation()}
          >
            <h2>Move this note to Trash?</h2>
            <p>
              "{pendingDelete.title || "Untitled note"}" will be moved to Trash and synced to the server. You can restore it or permanently delete it from Trash.
            </p>
            <div className="prompt-actions">
              <button
                className="ghost-btn"
                onClick={() => setPendingDelete(null)}
              >
                Cancel
              </button>
              <button
                className="danger-btn"
                onClick={() => {
                  const target = pendingDelete;
                  setPendingDelete(null);
                  void deleteNote(target);
                }}
              >
                Move to Trash
              </button>
            </div>
          </div>
        </div>
      )}

      {pendingPurge && (
        <div className="modal-backdrop" onClick={() => setPendingPurge(null)}>
          <div
            className="modal confirm-dialog"
            onClick={(e) => e.stopPropagation()}
          >
            <h2>
              {pendingPurge.kind === "all"
                ? "Empty Trash?"
                : "Permanently delete this note?"}
            </h2>
            <p>
              {pendingPurge.kind === "all"
                ? `${pendingPurge.count} note(s) in Trash will be permanently deleted and removed from WebDAV on the next sync. This cannot be undone.`
                : `"${pendingPurge.note.title || "Untitled note"}" will be permanently deleted and removed from WebDAV on the next sync. This cannot be undone.`}
            </p>
            <div className="prompt-actions">
              <button
                className="ghost-btn"
                onClick={() => setPendingPurge(null)}
              >
                Cancel
              </button>
              <button className="danger-btn" onClick={() => void confirmPurge()}>
                {pendingPurge.kind === "all" ? "Empty Trash" : "Delete permanently"}
              </button>
            </div>
          </div>
        </div>
      )}

      {printJob && <PrintSheet job={printJob} onReady={handlePrintReady} />}

      {printJob && <div className="pdf-busy">Generating PDF…</div>}
    </div>
  );
}
