import { useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowDown, ArrowUp, ListTodo, Pencil, Play, Plus, Trash2 } from "lucide-react";
import ReactMarkdown from "react-markdown";
import { request } from "./api";
import { TaskPromptEditor } from "./TaskPromptEditor";
import { GitHubIssueImport } from "./GitHubIssueImport";

type Task = { id: string; directory: string; name: string; prompt: string; order: number; status: "open" | "in-progress" | "done" };

export function TaskPanel({ directory, queueActive, connected, queueRevision, startQueue, runTask, actionBusy }: {
  directory: string; queueActive: boolean;
  connected: boolean; queueRevision: number; startQueue: () => void;
  runTask: (taskId: string) => void; actionBusy: boolean;
}) {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<Task | "new" | null>(null);
  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [promptHasText, setPromptHasText] = useState(false);
  const [status, setStatus] = useState<Task["status"]>("open");
  const [reload, setReload] = useState(0);
  const formRef = useRef<HTMLDialogElement>(null);
  const visibleTasks = tasks.filter((task) => task.status !== "done");

  useEffect(() => {
    let current = true;
    setLoading(true);
    request<Task[]>(`/api/tasks?directory=${encodeURIComponent(directory)}`).then((items) => {
      if (current) setTasks(items);
    }).catch((reason: unknown) => {
      if (current) setError(reason instanceof Error ? reason.message : String(reason));
    }).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [directory, reload, queueRevision]);

  useEffect(() => {
    if (!editing) return;
    const dialog = formRef.current;
    if (!dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, [editing]);

  function edit(task: Task | "new") {
    setEditing(task);
    setName(task === "new" ? "" : task.name);
    setPrompt(task === "new" ? "" : task.prompt);
    setPromptHasText(task !== "new" && Boolean(task.prompt.trim()));
    setStatus(task === "new" ? "open" : task.status);
  }

  async function mutate(path: string, method: string, body?: unknown): Promise<boolean> {
    setBusy(true);
    setError("");
    try {
      await request(path, method, body);
      setReload((value) => value + 1);
      return true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      setReload((value) => value + 1);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!editing) return;
    const success = editing === "new"
      ? await mutate("/api/tasks", "POST", { directory, name, prompt, status: "open" })
      : await mutate(`/api/tasks/${editing.id}`, "PATCH", { name, prompt, status });
    if (success) setEditing(null);
  }

  function move(index: number, offset: number) {
    const reordered = [...tasks];
    const target = index + offset;
    if (target < 0 || target >= visibleTasks.length) return;
    const from = reordered.findIndex((task) => task.id === visibleTasks[index].id);
    const to = reordered.findIndex((task) => task.id === visibleTasks[target].id);
    [reordered[from], reordered[to]] = [reordered[to], reordered[from]];
    void mutate("/api/tasks/order", "PUT", { directory, ids: reordered.map((task) => task.id) });
  }

  return <section className="task-panel">
    <div className="section-heading"><div><span className="eyebrow">YOUR WORK</span><h3>Tasks</h3><p>Run open tasks in order or individually, or manage their statuses manually.</p></div>
      <div className="actions"><button className="secondary" disabled={busy || actionBusy || loading || queueActive || !connected || !tasks.some((task) => task.status === "open")} onClick={startQueue}>Start queue</button>
      <GitHubIssueImport directory={directory} disabled={busy || loading || queueActive} imported={() => setReload((value) => value + 1)} />
      <button className="primary" disabled={busy || loading || queueActive} onClick={() => edit("new")}><Plus size={16} /> New task</button></div></div>
    <p className="notice">Running a task or starting the queue immediately replaces the current session with a fresh Auto-model, Plan-mode session. Complete a single task explicitly to finish its run; completing a queued task starts the next task.</p>
    {error && !editing && <div role="alert" className="error">{error} <button className="text-button" onClick={() => { setError(""); setReload((value) => value + 1); }}>Retry</button></div>}
    {editing && <dialog ref={formRef} className="modal task-modal" aria-labelledby="task-form-title" onCancel={(event) => { event.preventDefault(); if (!busy) setEditing(null); }}>
      <form className="task-form" onSubmit={(event) => void save(event)}>
        <h3 id="task-form-title">{editing === "new" ? "New task" : "Edit task"}</h3>
        {error && <div role="alert" className="error">{error}</div>}
        <label>Name<input required value={name} onChange={(event) => setName(event.target.value)} /></label>
        <TaskPromptEditor initialPrompt={editing === "new" ? "" : editing.prompt} onChange={(value, hasText) => { setPrompt(value); setPromptHasText(hasText); }} />
        {editing !== "new" && <label>Status<select value={status} onChange={(event) => setStatus(event.target.value as Task["status"])}><option value="open">Open</option><option value="in-progress">In progress</option><option value="done">Done</option></select></label>}
        <div className="actions"><button type="button" className="secondary" disabled={busy} onClick={() => setEditing(null)}>Cancel</button><button className="primary" disabled={busy || queueActive || !name.trim() || !promptHasText}>Save task</button></div>
      </form>
    </dialog>}
    {loading ? <p role="status" className="muted">Loading tasks…</p> : !error && visibleTasks.length === 0 ? <div className="task-empty"><ListTodo size={22} /><h3>{tasks.length === 0 ? "No tasks yet" : "No active tasks"}</h3><p>{tasks.length === 0 ? "Add a task to keep your next steps in one place." : "Completed tasks are hidden."}</p></div> : <ol className="task-list">
      {visibleTasks.map((task, index) => <li className="task-row" key={task.id}>
        <div className="task-number">{String(index + 1).padStart(2, "0")}</div>
        <div className="task-content"><div className="task-title"><strong>{task.name}</strong><span className={`task-status ${task.status}`}>{task.status === "in-progress" ? "In progress" : "Open"}</span></div><div className="markdown task-prompt-preview"><ReactMarkdown components={{ a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noopener noreferrer" /> }}>{task.prompt}</ReactMarkdown></div></div>
        <div className="task-actions">
          <button aria-label={`Run ${task.name}`} title="Run task" disabled={busy || actionBusy || loading || queueActive || !connected || task.status !== "open"} onClick={() => runTask(task.id)}><Play size={16} /></button>
          <button aria-label={`Move ${task.name} up`} title="Move up" disabled={busy || loading || queueActive || index === 0} onClick={() => move(index, -1)}><ArrowUp size={16} /></button>
          <button aria-label={`Move ${task.name} down`} title="Move down" disabled={busy || loading || queueActive || index === visibleTasks.length - 1} onClick={() => move(index, 1)}><ArrowDown size={16} /></button>
          <button aria-label={`Edit ${task.name}`} title="Edit" disabled={busy || loading || queueActive} onClick={() => edit(task)}><Pencil size={16} /></button>
          <button aria-label={`Delete ${task.name}`} title="Delete" disabled={busy || loading || queueActive} onClick={() => { if (window.confirm(`Delete task "${task.name}"?`)) void mutate(`/api/tasks/${task.id}`, "DELETE"); }}><Trash2 size={16} /></button>
        </div>
      </li>)}
    </ol>}
  </section>;
}
