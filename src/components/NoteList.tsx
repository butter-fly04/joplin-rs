import { useState, type RefObject } from "react";
import { NOTE_DRAG_TYPE } from "../types";
import type { NoteSummary } from "../types";

interface Props {
  notes: NoteSummary[];
  activeId: string | null;
  /** Card whose context menu is open — highlighted so the menu has an anchor. */
  contextId: string | null;
  /** Recycle-bin list: read-only cards, deletion dates, no drag-to-move. */
  trash?: boolean;
  /** A new note needs a real notebook, so the button is off in the bin. */
  canCreate?: boolean;
  searchValue: string;
  searchRef: RefObject<HTMLInputElement | null>;
  onSearchChange: (value: string) => void;
  onSelect: (id: string) => void;
  onNew: () => void;
  onCardContext: (note: NoteSummary, x: number, y: number) => void;
}

function formatTime(ts: number): string {
  if (!ts) return "";
  const date = new Date(ts);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" });
  }
  if (date.getFullYear() === now.getFullYear()) {
    return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  }
  return date.toLocaleDateString("en-US");
}

export default function NoteList({
  notes,
  activeId,
  contextId,
  trash = false,
  canCreate = true,
  searchValue,
  searchRef,
  onSearchChange,
  onSelect,
  onNew,
  onCardContext,
}: Props) {
  // Cards are draggable so they can be dropped on a notebook in the sidebar;
  // the id travels in a custom MIME type, the plain-text payload is a fallback
  // for anything outside the app that accepts a drop.
  const [draggingId, setDraggingId] = useState<string | null>(null);
  return (
    <section className="note-list">
      <header className="list-head">
        <div className="list-search">
          <span className="search-icon">⌕</span>
          <input
            ref={searchRef}
            value={searchValue}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="Search  Ctrl+F"
            aria-label="Search notes"
          />
          {searchValue && (
            <button
              className="clear-btn"
              title="Clear search"
              onClick={() => onSearchChange("")}
            >
              ×
            </button>
          )}
        </div>
        <button
          className="list-new-btn"
          title={canCreate ? "New note (Ctrl+N)" : "Cannot create notes in Trash"}
          disabled={!canCreate}
          onClick={onNew}
        >
          ＋ New note
        </button>
      </header>
      <div className="list-scroll">
        {notes.length === 0 && (
          <div className="list-empty">
            {trash ? "Trash is empty" : "No notes here yet"}
          </div>
        )}
        {notes.map((note) => (
          <button
            key={note.id}
            className={`note-card ${trash ? "trash-card" : ""} ${
              activeId === note.id ? "active" : ""
            } ${draggingId === note.id ? "dragging" : ""} ${
              contextId === note.id ? "context-target" : ""
            }`}
            onClick={() => onSelect(note.id)}
            onContextMenu={(e) => {
              e.preventDefault();
              onCardContext(note, e.clientX, e.clientY);
            }}
            draggable={!trash}
            onDragStart={(e) => {
              e.dataTransfer.setData(NOTE_DRAG_TYPE, note.id);
              e.dataTransfer.setData("text/plain", note.title || "Untitled note");
              e.dataTransfer.effectAllowed = "move";
              setDraggingId(note.id);
            }}
            onDragEnd={() => setDraggingId(null)}
          >
            <div className="card-top">
              <span className="card-title">
                {note.todoCompleted ? "☑ " : note.isTodo ? "☐ " : ""}
                {note.title || "Untitled note"}
              </span>
              <span
                className="card-time"
                title={trash ? "Deleted" : "Updated"}
              >
                {trash
                  ? `Deleted ${formatTime(note.deletedTime ?? note.updatedTime)}`
                  : formatTime(note.updatedTime)}
              </span>
            </div>
            <div className="card-excerpt">{note.excerpt || "Empty note"}</div>
          </button>
        ))}
      </div>
    </section>
  );
}
