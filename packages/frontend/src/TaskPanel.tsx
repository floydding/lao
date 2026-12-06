import { useEffect, useState, type FormEvent } from "react";
import { ArrowDown, ArrowUp, ListTodo, Pencil, Plus, Trash2 } from "lucide-react";
import { request } from "./api";

type Task = { id: string; directory: string; name: string; prompt: string; order: number; status: "open" | "in-progress" | "done" };

export function TaskPanel({ directory, copyPrompt }: { directory: string; copyPrompt: (text: string) => void }) {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<Task | "new" | null>(null);
  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [status, setStatus] = useState<Task["status"]>("open");
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let current = true;
    setLoading(true);
    request<Task[]>(`/api/tasks?directory=${encodeURIComponent(directory)}`).then((items) => {
      if (current) setTasks(items);
    }).catch((reason: unknown) => {
      if (current) setError(reason instanceof Error ? reason.message : String(reason));
    }).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [directory, reload]);

  function edit(task: Task | "new") {
    setEditing(task);
    setName(task === "new" ? "" : task.name);
    setPrompt(task === "new" ? "" : task.prompt);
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
      ? await mutate("/api/tasks", "POST", { directory, name, prompt, status })
      : await mutate(`/api/tasks/${editing.id}`, "PATCH", { name, prompt, status });
    if (success) setEditing(null);
  }

  function move(index: number, offset: number) {
    const reordered = [...tasks];
    const target = index + offset;
    if (target < 0 || target >= reordered.length) return;
    [reordered[index], reordered[target]] = [reordered[target], reordered[index]];
    void mutate("/api/tasks/order", "PUT", { directory, ids: reordered.map((task) => task.id) });
  }

  return <section className="task-panel">
    <div className="section-heading"><div><span className="eyebrow">YOUR WORK</span><h3>Tasks</h3><p>Organize work for this workspace. Status is updated manually.</p></div>
      <button className="primary" disabled={busy || loading} onClick={() => edit("new")}><Plus size={16} /> New task</button></div>
    {error && <div role="alert" className="error">{error} <button className="text-button" onClick={() => { setError(""); setReload((value) => value + 1); }}>Retry</button></div>}
    {editing && <form className="task-form" onSubmit={(event) => void save(event)}>
      <h3>{editing === "new" ? "New task" : "Edit task"}</h3>
      <label>Name<input required value={name} onChange={(event) => setName(event.target.value)} /></label>
      <label>Prompt<textarea required rows={4} value={prompt} onChange={(event) => setPrompt(event.target.value)} /></label>
      <label>Status<select value={status} onChange={(event) => setStatus(event.target.value as Task["status"])}><option value="open">Open</option><option value="in-progress">In progress</option><option value="done">Done</option></select></label>
      <div className="actions"><button type="button" className="secondary" disabled={busy} onClick={() => setEditing(null)}>Cancel</button><button className="primary" disabled={busy || !name.trim() || !prompt.trim()}>Save task</button></div>
    </form>}
    {loading ? <p role="status" className="muted">Loading tasks…</p> : !error && tasks.length === 0 ? <div className="task-empty"><ListTodo size={22} /><h3>No tasks yet</h3><p>Add a task to keep your next steps in one place.</p></div> : <ol className="task-list">
      {tasks.map((task, index) => <li className="task-row" key={task.id}>
        <div className="task-number">{String(index + 1).padStart(2, "0")}</div>
        <div className="task-content"><div className="task-title"><strong>{task.name}</strong><span className={`task-status ${task.status}`}>{task.status === "in-progress" ? "In progress" : task.status === "done" ? "Done" : "Open"}</span></div><p>{task.prompt}</p>
          <button className="text-button" disabled={busy || loading} onClick={() => copyPrompt(task.prompt)}>Copy prompt to session</button></div>
        <div className="task-actions">
          <button aria-label={`Move ${task.name} up`} title="Move up" disabled={busy || loading || index === 0} onClick={() => move(index, -1)}><ArrowUp size={16} /></button>
          <button aria-label={`Move ${task.name} down`} title="Move down" disabled={busy || loading || index === tasks.length - 1} onClick={() => move(index, 1)}><ArrowDown size={16} /></button>
          <button aria-label={`Edit ${task.name}`} title="Edit" disabled={busy || loading} onClick={() => edit(task)}><Pencil size={16} /></button>
          <button aria-label={`Delete ${task.name}`} title="Delete" disabled={busy || loading} onClick={() => { if (window.confirm(`Delete task "${task.name}"?`)) void mutate(`/api/tasks/${task.id}`, "DELETE"); }}><Trash2 size={16} /></button>
        </div>
      </li>)}
    </ol>}
  </section>;
}
