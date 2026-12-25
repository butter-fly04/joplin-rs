import { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import type { SyncConfig, SyncProgress, SyncResult } from "../types";

interface Props {
  onClose: () => void;
  onSaved: () => void;
  onSync: (dryRun: boolean) => void;
  busy: boolean;
  progress: SyncProgress | null;
  result: SyncResult | null;
  error: string | null;
}

function formatTime(ts: number): string {
  if (!ts) return "Never synced";
  return new Date(ts).toLocaleString("en-US");
}

/** Detail behind the deletion count: which side actually dropped the items. */
function deleteDetail(result: SyncResult): string {
  const parts: string[] = [];
  if (result.deletedRemote > 0) {
    parts.push(`${result.deletedRemote} item(s) deleted locally and synced to the server`);
  }
  if (result.deletedLocal > 0) {
    parts.push(`${result.deletedLocal} item(s) deleted on the server and removed locally`);
  }
  return parts.join("；");
}

export default function SyncDialog({
  onClose,
  onSaved,
  onSync,
  busy,
  progress,
  result,
  error,
}: Props) {
  const [config, setConfig] = useState<SyncConfig | null>(null);
  const [dataDir, setDataDir] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [cfg, dir] = await Promise.all([
        api.syncGetConfig(),
        api.appDataDir(),
      ]);
      setConfig(cfg);
      setDataDir(dir);
    } catch (e) {
      setLocalError(String(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const patch = (p: Partial<SyncConfig>) =>
    setConfig((c) => (c ? { ...c, ...p } : c));

  const save = async (): Promise<boolean> => {
    if (!config) return false;
    try {
      await api.syncSetConfig(config);
      setNotice("Settings saved");
      onSaved();
      return true;
    } catch (e) {
      setLocalError(String(e));
      return false;
    }
  };

  const test = async () => {
    if (!config) return;
    setTesting(true);
    setNotice(null);
    setLocalError(null);
    try {
      // Test the values currently in the form, even before saving.
      setNotice(await api.syncTest(config));
    } catch (e) {
      setLocalError(String(e));
    } finally {
      setTesting(false);
    }
  };

  const sync = async (dryRun: boolean) => {
    setNotice(null);
    setLocalError(null);
    if (!(await save())) return;
    onSync(dryRun);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal sync-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="sync-head">
          <h2>Sync settings · WebDAV</h2>
          <button className="icon-btn" onClick={onClose} title="Close">
            ×
          </button>
        </div>

        <p className="sync-hint">
          Use the same WebDAV directory as the official Joplin client. This app
          reads data only from here: notes, notebooks, tags, and attachments are
          downloaded through sync. It does not read any files from your local Joplin installation.
        </p>

        {config ? (
          <div className="sync-form">
            <label>
              <span>WebDAV URL</span>
              <input
                value={config.url}
                placeholder="https://example.com/remote.php/dav/files/user/Joplin/"
                onChange={(e) => patch({ url: e.target.value })}
              />
            </label>
            <div className="sync-row">
              <label>
                <span>Username</span>
                <input
                  value={config.username}
                  onChange={(e) => patch({ username: e.target.value })}
                />
              </label>
              <label>
                <span>Password</span>
                <input
                  type="password"
                  value={config.password}
                  placeholder="WebDAV password"
                  onChange={(e) => patch({ password: e.target.value })}
                />
              </label>
            </div>
            <div className="sync-checks">
              <label className="check">
                <input
                  type="checkbox"
                  checked={config.autoSync}
                  onChange={(e) => patch({ autoSync: e.target.checked })}
                />
                <span>Automatic sync</span>
              </label>
              <label className="check inline-number">
                <span>Interval</span>
                <input
                  type="number"
                  min={1}
                  max={720}
                  value={config.intervalMinutes}
                  onChange={(e) =>
                    patch({ intervalMinutes: Number(e.target.value) || 1 })
                  }
                />
                <span>minutes</span>
              </label>
              <label className="check">
                <input
                  type="checkbox"
                  checked={config.allowInvalidCerts}
                  onChange={(e) =>
                    patch({ allowInvalidCerts: e.target.checked })
                  }
                />
                <span>Allow self-signed certificates</span>
              </label>
            </div>
            <div className="sync-meta">
              Last sync: {formatTime(config.lastSyncAt)}
              {config.lastMessage ? ` · ${config.lastMessage}` : ""}
            </div>
          </div>
        ) : (
          <div className="sync-loading">Loading sync settings…</div>
        )}

        {(notice || localError || error) && (
          <div className={`sync-notice ${localError || error ? "bad" : ""}`}>
            {localError || error || notice}
          </div>
        )}

        {busy && (
          <div className="sync-progress">
            <div className="sync-progress-label">
              {progress?.message ?? "Syncing…"}
            </div>
            {progress && progress.total > 0 && (
              <div className="sync-bar">
                <div
                  style={{
                    width: `${Math.min(
                      100,
                      (progress.current / progress.total) * 100,
                    )}%`,
                  }}
                />
              </div>
            )}
          </div>
        )}

        {result && !busy && (
          <div className="sync-result">
            <strong>{result.dryRun ? "Preview results" : "Sync results"}</strong>
            <div>
              Downloaded {result.downloaded} · Uploaded {result.uploaded} · Skipped{" "}
              {result.skipped} · Deleted locally {result.deletedLocal} · Deleted remotely{" "}
              {result.deletedRemote}
            </div>
            <div>
              Remote items {result.remoteItems} · Local items {result.localItems} ·
              Attachments ↓{result.resourcesDown} ↑{result.resourcesUp}
            </div>
            {(result.deletedLocal > 0 || result.deletedRemote > 0) && (
              <div className="sync-deleted">
                {`${result.deletedLocal + result.deletedRemote} item(s) deleted in this sync: ${deleteDetail(result)}`}
              </div>
            )}
            {result.unsupported > 0 && (
              <div className="sync-ignored">
                Ignored {result.unsupported} unsupported remote item(s) (such as Joplin revision history).
                These files remain unchanged on the server and are not downloaded, modified, or deleted.
              </div>
            )}
            {result.conflicts > 0 && (
              <div className="sync-conflicts">
                <div>
                  ⚠ {result.conflicts} note(s) were edited on both sides. The newer version
                  was kept as the original; the other was saved as a timestamped conflict copy
                  and synced to the server. Neither version was lost.
                </div>
                {result.conflictNotes.slice(0, 5).map((n, i) => (
                  <div key={i}>· {n}</div>
                ))}
                {result.conflictNotes.length > 5 && (
                  <div>… and {result.conflictNotes.length - 5} more</div>
                )}
              </div>
            )}
            {result.message && <div className="sync-message">{result.message}</div>}
            {result.errors.length > 0 && (
              <div className="sync-errors">
                {result.errors.slice(0, 5).map((e, i) => (
                  <div key={i}>⚠ {e}</div>
                ))}
                {result.errors.length > 5 && (
                  <div>… and {result.errors.length - 5} more</div>
                )}
              </div>
            )}
          </div>
        )}

        <div className="sync-actions">
          <button
            className="ghost-btn"
            disabled={testing || !config}
            onClick={() => void test()}
          >
            {testing ? "Testing…" : "Test connection"}
          </button>
          <button className="ghost-btn" onClick={() => void save()}>
            Save
          </button>
          <span className="spacer" />
          <button
            className="ghost-btn"
            disabled={busy}
            onClick={() => void sync(true)}
          >
            Preview (no changes)
          </button>
          <button
            className="primary-btn"
            disabled={busy}
            onClick={() => void sync(false)}
          >
            {busy ? "Syncing…" : "Sync now"}
          </button>
        </div>

        <p className="sync-footnote">
          The password is stored in plain text in this app's sync.json (readable only by your user).
          For the first sync, use Preview to review the number of items to upload and download before syncing.
        </p>

        <div className="sync-datadir">
          <span>App data directory</span>
          <code>{dataDir ?? "Loading…"}</code>
          <small>Settings, database, attachments, and logs are stored here. Override with JOPLIN_RS_DATA_DIR.</small>
        </div>
      </div>
    </div>
  );
}
