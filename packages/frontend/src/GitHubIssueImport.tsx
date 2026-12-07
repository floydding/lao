import { useEffect, useRef, useState } from "react";
import { request } from "./api";

type Repository = { name: string; host: string };
type Issue = { number: number; title: string; body: string | null; url: string };
type IssueList = { repository: Repository; issues: Issue[] };

export function GitHubIssueImport({ directory, disabled, imported }: {
  directory: string; disabled: boolean; imported: () => void;
}) {
  const [isRepository, setIsRepository] = useState(false);
  const [detectionError, setDetectionError] = useState("");
  const [detectionRevision, setDetectionRevision] = useState(0);
  const [open, setOpen] = useState(false);
  const [issues, setIssues] = useState<IssueList | null>(null);
  const [selected, setSelected] = useState<number[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    let current = true;
    setIsRepository(false);
    setDetectionError("");
    request<{ isRepository: boolean }>(`/api/github/repository?directory=${encodeURIComponent(directory)}`)
      .then((result) => { if (current) setIsRepository(result.isRepository); })
      .catch((reason: unknown) => { if (current) setDetectionError(reason instanceof Error ? reason.message : String(reason)); });
    return () => { current = false; };
  }, [directory, detectionRevision]);

  useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let current = true;
    setLoading(true);
    setError("");
    setIssues(null);
    setSelected([]);
    request<IssueList>(`/api/github/issues?directory=${encodeURIComponent(directory)}`)
      .then((result) => { if (current) setIssues(result); })
      .catch((reason: unknown) => { if (current) setError(reason instanceof Error ? reason.message : String(reason)); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [open, directory, reload]);

  async function submit() {
    if (!issues || !selected.length || busy || disabled) return;
    setBusy(true);
    setError("");
    try {
      await request("/api/github/import", "POST", { directory, repository: issues.repository, numbers: selected });
      setOpen(false);
      imported();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  }

  return <>
    {isRepository && <button className="secondary" disabled={disabled} onClick={() => setOpen(true)}>Import GitHub issues</button>}
    {detectionError && <div role="alert" className="error">{detectionError} <button className="text-button" onClick={() => setDetectionRevision((value) => value + 1)}>Retry</button></div>}
    {open && <dialog ref={dialogRef} className="modal issue-modal" aria-labelledby="issue-modal-title" onCancel={(event) => { event.preventDefault(); if (!busy) setOpen(false); }}>
      <div className="section-heading"><div><h3 id="issue-modal-title">Import GitHub issues</h3>
        <p>{issues ? `${issues.repository.host}/${issues.repository.name}` : "Select open issues to create tasks."}</p></div></div>
      {error && <div role="alert" className="error">{error} {!issues && <button className="text-button" onClick={() => setReload((value) => value + 1)}>Retry</button>}</div>}
      {loading ? <p role="status" className="muted">Loading issues…</p> : issues && (issues.issues.length === 0
        ? <p className="muted">No open issues.</p>
        : <ul className="issue-list">{issues.issues.map((issue) => <li key={issue.number}>
          <label><input type="checkbox" checked={selected.includes(issue.number)} disabled={busy} onChange={(event) => {
            const checked = event.target.checked;
            setSelected((current) => checked ? [...current, issue.number] : current.filter((number) => number !== issue.number));
          }} /><span>#{issue.number} {issue.title}</span></label>
        </li>)}</ul>)}
      <div className="actions"><button type="button" className="secondary" disabled={busy} onClick={() => setOpen(false)}>Cancel</button>
        <button type="button" className="primary" disabled={busy || disabled || loading || !selected.length} onClick={() => void submit()}>Import selected</button></div>
    </dialog>}
  </>;
}
