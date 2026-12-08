import React, { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import ReactMarkdown from "react-markdown";
import { FolderOpen, MessageSquare, ListTodo, Square, Send, Plus } from "lucide-react";
import type { SessionState } from "../../backend/src/session";
import type { QueueState } from "../../backend/src/queue";
import { TaskPanel } from "./TaskPanel";
import { request } from "./api";
import { useAgentAlerts } from "./alerts";

type Directory = { path: string; parent: string; directories: Array<{ name: string; path: string }> };
type FormValue = string | number | boolean | string[];
type View = "conversation" | "tasks";
const workspaceStorageKey = "lao.workspace";

function readView(): View {
  return new URLSearchParams(window.location.search).get("view") === "tasks" ? "tasks" : "conversation";
}

function updateViewUrl(view: View, replace = false) {
  const url = new URL(window.location.href);
  url.searchParams.set("view", view === "conversation" ? "session" : "tasks");
  if (replace) window.history.replaceState(window.history.state, "", url);
  else window.history.pushState(window.history.state, "", url);
}

function readWorkspace(): { path: string | null; error: string } {
  try {
    return { path: window.localStorage.getItem(workspaceStorageKey) || null, error: "" };
  } catch (error) {
    console.error("Could not read saved workspace:", error);
    return { path: null, error: "Could not restore the workspace from browser storage." };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function composerMode(state: SessionState) {
  const option = state.configOptions.find((option) => option.type === "select" && option.category === "mode");
  const mode = option?.type === "select" ? option.currentValue : state.modes?.currentModeId;
  switch (mode) {
    case "plan":
    case "https://agentclientprotocol.com/protocol/session-modes#plan":
      return "plan";
    case "interactive":
    case "agent":
    case "ask":
    case "https://agentclientprotocol.com/protocol/session-modes#agent":
      return "interactive";
    case "autopilot":
    case "https://agentclientprotocol.com/protocol/session-modes#autopilot":
      return "autopilot";
    default:
      return undefined;
  }
}

export function App() {
  const alerts = useAgentAlerts();
  const [savedWorkspace] = useState(readWorkspace);
  const [storageError, setStorageError] = useState(savedWorkspace.error);
  const [state, setState] = useState<SessionState | null>(null);
  const [queue, setQueue] = useState<QueueState | null>(null);
  const [connected, setConnected] = useState(false);
  const [directory, setDirectory] = useState<Directory | null>(null);
  const [error, setError] = useState("");
  const [browseError, setBrowseError] = useState("");
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [sessionBusy, setSessionBusy] = useState(false);
  const [replacingSession, setReplacingSession] = useState(false);
  const [focusReviewFeedback, setFocusReviewFeedback] = useState(false);
  const [workspace, setWorkspace] = useState<string | null>(savedWorkspace.path);
  const [browsing, setBrowsing] = useState(!savedWorkspace.path);
  const [view, setView] = useState<View>(readView);
  const conversationRef = useRef<HTMLElement>(null);
  const composerRef = useRef<HTMLFormElement>(null);
  const browserRef = useRef<HTMLDialogElement>(null);
  const failedBrowsePath = useRef<string | undefined>(undefined);
  const followConversation = useRef(true);
  const previousQueue = useRef<QueueState | null>(null);
  const activeRequests = useRef(0);
  const activeSessionRequests = useRef(0);
  const replacingSessionRef = useRef(false);
  const active = state && state.status !== "idle" && state.status !== "failed";
  const queueActive = queue?.status === "running" || queue?.status === "stopping";
  const selectedWorkspace = queueActive ? queue.directory : active ? state.cwd : workspace;
  const showBrowser = !queueActive && !active && browsing;
  const promptReadOnly = busy || !connected || Boolean(state?.promptPending) || Boolean(state?.planActionPending) ||
    (queueActive && queue.phase !== "waiting");
  const canSendPrompt = Boolean(prompt.trim()) && !busy && connected && Boolean(state) &&
    !state?.promptPending && !state?.planActionPending && (!queueActive || queue.phase === "waiting");

  function selectView(next: View, replace = false) {
    updateViewUrl(next, replace);
    setView(next);
  }

  useEffect(() => {
    const onPopState = () => setView(readView());
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    if (!workspace) return;
    try {
      window.localStorage.setItem(workspaceStorageKey, workspace);
      setStorageError("");
    } catch (error) {
      console.error("Could not save workspace:", error);
      setStorageError("Could not save the workspace to browser storage.");
    }
  }, [workspace]);

  useEffect(() => {
    if (!focusReviewFeedback || busy || state?.promptPending || state?.planActionPending) return;
    const textarea = composerRef.current?.querySelector("textarea");
    if (textarea && !textarea.readOnly) {
      textarea.focus();
      setFocusReviewFeedback(false);
    }
  }, [focusReviewFeedback, busy, state?.promptPending, state?.planActionPending, queue?.phase, view]);

  useEffect(() => {
    const stream = new EventSource("/api/events");
    stream.onopen = () => { alerts.reset(); setConnected(true); };
    stream.onerror = () => { alerts.reset(); setConnected(false); };
    stream.addEventListener("state", (event: MessageEvent<string>) => {
      const next = JSON.parse(event.data) as SessionState;
      alerts.observe(next);
      setState(next);
      if (next.cwd && next.status !== "idle" && next.status !== "failed") {
        setWorkspace(next.cwd);
        setBrowsing(false);
      }
    });
    stream.addEventListener("queue", (event: MessageEvent<string>) => {
      const next = JSON.parse(event.data) as QueueState;
      const previous = previousQueue.current;
      previousQueue.current = next;
      setQueue(next);
      if (previous && next.status === "running" &&
          (previous.status !== "running" || next.completed > previous.completed)) {
        selectView("conversation", true);
      }
      if ((next.status === "running" || next.status === "stopping") && next.directory) {
        setWorkspace(next.directory);
        setBrowsing(false);
      }
    });
    void browse();
    return () => stream.close();
  }, []);

  useEffect(() => {
    const element = conversationRef.current;
    if (!element || !followConversation.current) return;
    if (window.matchMedia("(max-width: 700px)").matches) {
      window.scrollTo(0, document.documentElement.scrollHeight);
    } else {
      element.scrollTop = element.scrollHeight;
    }
  }, [state?.transcript, state?.interactions, state?.planReview, view]);

  useEffect(() => {
    function onScroll() {
      if (window.matchMedia("(max-width: 700px)").matches && conversationRef.current) {
        followConversation.current = document.documentElement.scrollHeight - window.scrollY - window.innerHeight < 80;
      }
    }
    window.addEventListener("scroll", onScroll);
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  useLayoutEffect(() => {
    const composer = composerRef.current;
    const session = composer?.parentElement;
    if (!composer || !session) return;
    function updateHeight() {
      if (!composer || !session) return;
      session.style.setProperty("--composer-height", `${composer.getBoundingClientRect().height}px`);
    }
    updateHeight();
    const observer = new ResizeObserver(updateHeight);
    observer.observe(composer);
    return () => {
      observer.disconnect();
      session.style.removeProperty("--composer-height");
    };
  }, [state?.status, view]);

  useEffect(() => {
    if (!showBrowser) return;
    const dialog = browserRef.current;
    if (!dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, [showBrowser]);

  async function browse(path?: string) {
    try {
      const query = path ? `?path=${encodeURIComponent(path)}` : "";
      setDirectory(await request<Directory>(`/api/directories${query}`));
      setBrowseError("");
    } catch (reason) {
      failedBrowsePath.current = path;
      setBrowseError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  function beginRequest(sessionRequest = false) {
    activeRequests.current++;
    setBusy(true);
    if (sessionRequest) {
      activeSessionRequests.current++;
      setSessionBusy(true);
    }
  }

  function endRequest(sessionRequest = false) {
    activeRequests.current--;
    setBusy(activeRequests.current > 0);
    if (sessionRequest) {
      activeSessionRequests.current--;
      setSessionBusy(activeSessionRequests.current > 0);
    }
  }

  async function action(path: string, method = "POST", body?: unknown) {
    setError("");
    const sessionRequest = path === "/api/session";
    beginRequest(sessionRequest);
    try {
      await request(path, method, body);
      return true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      return false;
    } finally {
      endRequest(sessionRequest);
    }
  }

  async function newSession(cwd: string) {
    if (replacingSessionRef.current) return;
    if (!window.confirm("Start a new session? The current conversation will not be restored.")) return;
    replacingSessionRef.current = true;
    setReplacingSession(true);
    setError("");
    beginRequest(true);
    try {
      await request("/api/session", "DELETE");
      setPrompt("");
      setFocusReviewFeedback(false);
      await request("/api/session", "POST", { cwd });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      replacingSessionRef.current = false;
      setReplacingSession(false);
      endRequest(true);
    }
  }

  async function startTaskQueue(directory: string, taskId?: string) {
    if (await action("/api/queue", "POST", { directory, ...(taskId ? { taskId } : {}) })) {
      selectView("conversation", true);
    }
  }

  async function sendPrompt(event: FormEvent) {
    event.preventDefault();
    if (!canSendPrompt) return;
    composerRef.current?.querySelector("textarea")?.focus();
    if (await action("/api/prompt", "POST", { text: prompt })) setPrompt("");
  }

  function handlePromptKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Enter" && event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      if (canSendPrompt) composerRef.current?.requestSubmit();
      return;
    }

    if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    if (event.repeat || promptReadOnly) return;

    const direction = event.shiftKey ? -1 : 1;
    const modeOption = state?.configOptions.find((option) => option.type === "select" && option.category === "mode");
    if (modeOption?.type === "select") {
      const modes = modeOption.options.flatMap((entry) => "options" in entry ? entry.options : [entry]);
      if (modes.length < 2) return;
      const currentIndex = modes.findIndex((mode) => mode.value === modeOption.currentValue);
      const nextMode = modes[(currentIndex + direction + modes.length) % modes.length];
      void action("/api/config", "POST", { id: modeOption.id, value: nextMode.value });
      return;
    }

    const legacyMode = state?.modes;
    if (!legacyMode || legacyMode.availableModes.length < 2) return;
    const currentIndex = legacyMode.availableModes.findIndex((mode) => mode.id === legacyMode.currentModeId);
    const nextMode = legacyMode.availableModes[(currentIndex + direction + legacyMode.availableModes.length) % legacyMode.availableModes.length];
    void action("/api/config", "POST", { id: "legacy-mode", value: nextMode.id });
  }

  return (
    <main className="app-shell">
      <aside className="sidebar">
        <div className="brand"><div><h1>lao<span>.</span></h1><p>Local agent orchestrator</p></div><span className="version">LOCAL</span></div>
        <div className="sidebar-label">WORKSPACE</div>
        <div className="workspace-card">
          <FolderOpen size={17} aria-hidden="true" />
          <div><strong>{selectedWorkspace?.split("/").filter(Boolean).at(-1) || (selectedWorkspace ? "/" : "Choose a workspace")}</strong><small className="path">{selectedWorkspace || "Select a local directory"}</small></div>
        </div>
        {!active && !queueActive && <button className="secondary full" onClick={() => setBrowsing(true)}>Browse directories</button>}
        <div className="sidebar-label nav-label">WORKSPACE VIEWS</div>
        <nav aria-label="Workspace views">
          <button className={view === "conversation" ? "nav-item selected" : "nav-item"} onClick={() => { if (view !== "conversation") selectView("conversation"); }}><MessageSquare size={17} /> Session {Boolean(state?.interactions.length) && <span className="pending-indicator">Needs attention</span>}</button>
          <button className={view === "tasks" ? "nav-item selected" : "nav-item"} onClick={() => { if (view !== "tasks") selectView("tasks"); }}><ListTodo size={17} /> Tasks</button>
        </nav>
        <div className="sidebar-footer"><span role="status" className={connected ? "connection connected" : "connection disconnected"}><i />{connected ? "Connected" : "Reconnecting…"}</span><p>Running locally on your machine</p></div>
      </aside>
      <div className="main-area">
        <header className="topbar"><div><span className="eyebrow">YOUR WORKSPACE</span><h2>{view === "conversation" ? "Session" : "Tasks"}</h2></div>
          <div className="alert-controls"><button className="secondary" type="button" onClick={() => void alerts.toggleAlerts()}>{alerts.enabled ? "Disable alerts" : "Enable alerts"}</button>
            {alerts.message && <span role="status">{alerts.message}</span>}</div>
          {!queueActive && state?.status === "ready" && <div className="session-controls">
            <button className="secondary" disabled={sessionBusy || !connected} onClick={() => {
              if (window.confirm("Stop the session? Its conversation will not be restored.")) void action("/api/session", "DELETE");
            }}><Square size={14} /> Stop session</button>
            <button className="secondary" disabled={replacingSession || !connected || !state.cwd} onClick={() => {
              if (state.cwd) void newSession(state.cwd);
            }}><Plus size={14} /> New session</button>
          </div>}
        </header>
        {(error || state?.error) && <p role="alert" className="error">{error || state?.error}</p>}
        {storageError && <p role="alert" className="error">{storageError}</p>}
        {queue?.status === "failed" && <p role="alert" className="error">Queue stopped: {queue.error}. Reopen the task to retry it.</p>}
        {queueActive && <section className="queue-bar" aria-label="Task queue">
          <div role="status"><strong>{queue.current?.name ?? "Preparing queue"}</strong> · {queue.completed} of {queue.total} complete · {queue.phase ?? queue.status}</div>
          <div className="actions"><button className="primary" disabled={busy || !connected || queue.phase !== "waiting" || state?.status !== "ready" || state.promptPending || state.planActionPending || state.interactions.length > 0} onClick={() => void action("/api/queue/complete")}>Complete task</button>
            <button className="secondary" disabled={busy || !connected || queue.status !== "running"} onClick={() => void action("/api/queue", "DELETE")}>Stop queue</button></div>
        </section>}
        {view === "tasks" && (selectedWorkspace ? <TaskPanel key={selectedWorkspace} directory={selectedWorkspace} queueActive={queueActive} connected={connected} actionBusy={busy} queueRevision={queue?.revision ?? 0} startQueue={() => { void startTaskQueue(selectedWorkspace); }} runTask={(taskId) => { void startTaskQueue(selectedWorkspace, taskId); }} /> : <div className="empty"><h3>Select a workspace first</h3><p>Tasks are stored per local directory.</p><button className="primary" onClick={() => setBrowsing(true)}>Choose a workspace</button></div>)}
        {view === "conversation" && <>
          {state?.status === "starting" || state?.status === "stopping" ? (
            <div className="empty"><p role="status">{state.status === "starting" ? `Starting Copilot in ${state.cwd}…` : "Stopping session…"}</p>{state.status === "starting" && !queueActive && <button className="secondary" disabled={replacingSession} onClick={() => void action("/api/session", "DELETE")}>Stop</button>}</div>
          ) : state?.status !== "ready" ? (
            <div className="empty"><div className="empty-icon"><MessageSquare size={22} /></div><h3>Ready when you are</h3><p>Start a session to work with Copilot in your local workspace.</p>
              <button className="primary" disabled={!selectedWorkspace || busy || !connected || queueActive} onClick={() => {
                if (selectedWorkspace) void action("/api/session", "POST", { cwd: selectedWorkspace });
              }}>Start session</button></div>
          ) : <div className="session">
            <SessionInfo state={state} />
            <section ref={conversationRef} onScroll={(event) => {
              const element = event.currentTarget;
              if (!window.matchMedia("(max-width: 700px)").matches) {
                followConversation.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
              }
            }} className="conversation" aria-label="Conversation" aria-live="polite">
              {state.transcript.length === 0 && <div className="conversation-empty"><h3>What would you like to work on?</h3><p>Ask a question or describe a task to get started.</p></div>}
              {state.transcript.map((entry, index) => entry.kind === "tool" ? <ToolActivity key={index} text={entry.text} /> : (
                <article key={index} className={`message ${entry.kind}`}><strong>{entry.kind === "user" ? "You" : "Copilot"}</strong>
                  {entry.kind === "agent" ? <div className="markdown"><ReactMarkdown components={{ a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noopener noreferrer" /> }}>{entry.text}</ReactMarkdown></div> : <p className="user-text">{entry.text}</p>}
                </article>
              ))}
              {state.interactions.map((interaction) => interaction.kind === "permission" ? (
                <section className="interaction" key={interaction.id}>
                  <h3>Permission requested</h3>
                  <p>Review the operation and full details before choosing. Always-allow choices may reduce future oversight.</p>
                  <pre>{JSON.stringify(interaction.request.toolCall, null, 2)}</pre>
                  {interaction.request.options.map((option) => <button className="secondary" key={option.optionId} disabled={busy || !connected} onClick={() => void action("/api/interaction", "POST", { id: interaction.id, value: option.optionId })}>{option.name} ({option.kind})</button>)}
                </section>
              ) : <Clarification key={interaction.id} interaction={interaction} disabled={busy || !connected} submit={(value) => void action("/api/interaction", "POST", { id: interaction.id, value })} />)}
              {state.planReview && <section className="interaction plan-review" aria-label="Plan review">
                <h2>Plan ready for review</h2>
                <p>Copilot's response</p>
                {state.planReview.summary ? <div className="markdown"><ReactMarkdown components={{ a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noopener noreferrer" /> }}>{state.planReview.summary}</ReactMarkdown></div> : <p>Copilot did not provide a summary.</p>}
                {state.planReview.plan ? <details open><summary>Saved plan</summary><div className="markdown"><ReactMarkdown components={{ a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noopener noreferrer" /> }}>{state.planReview.plan}</ReactMarkdown></div></details> : <p role="alert">{state.planReview.error}</p>}
                <p>Autopilot may automatically approve operations. Review the plan before executing.</p>
                <button disabled={busy || !connected || state.promptPending || state.planActionPending || !state.planReview.plan || (queueActive && queue.phase !== "waiting")} onClick={() => void action("/api/plan", "POST", { id: state.planReview!.id, action: "autopilot" })}>Execute in autopilot</button>
                <button disabled={busy || !connected || state.promptPending || state.planActionPending || (queueActive && queue.phase !== "waiting")} onClick={() => setFocusReviewFeedback(true)}>Review and change</button>
                <button disabled={busy || !connected || state.promptPending || state.planActionPending || !state.planReview.plan || (queueActive && queue.phase !== "waiting")} onClick={() => void action("/api/plan", "POST", { id: state.planReview!.id, action: "interactive" })}>Execute interactively</button>
                <button disabled={busy || !connected || state.promptPending || state.planActionPending || (queueActive && queue.phase !== "waiting")} onClick={() => void action("/api/plan", "POST", { id: state.planReview!.id, action: "dismiss" })}>Do nothing</button>
              </section>}
            </section>
            <form ref={composerRef} className="composer" data-mode={composerMode(state)} onSubmit={(event) => void sendPrompt(event)}>
              <label htmlFor="prompt">Message Copilot</label>
              <textarea id="prompt" placeholder="Ask Copilot to work on something…" value={prompt} onChange={(event) => setPrompt(event.target.value)} onKeyDown={handlePromptKeyDown} readOnly={promptReadOnly} rows={3} />
              <div className="composer-footer">
                <ConfigControls state={state} disabled={busy || !connected || state.planActionPending || (queueActive && queue.phase === "starting")} change={(id, value) => void action("/api/config", "POST", { id, value })} />
                <span className="composer-status" role="status">{state.promptPending ? `Working${state.foreground ? `: ${state.foreground}` : "…"}` : "Ready"}</span><div className="actions">
                {state.promptPending && !queueActive && <button className="secondary cancel-prompt" type="button" disabled={busy || !connected} onClick={() => void action("/api/cancel")}><Square size={15} aria-hidden="true" /><span>Cancel prompt</span></button>}
                <button className="primary send-prompt" type="submit" disabled={!canSendPrompt}><Send size={15} aria-hidden="true" /><span>Send</span></button>
              </div></div>
            </form>
          </div>}
        </>}
      </div>
      {showBrowser && <dialog ref={browserRef} className="modal browser" aria-labelledby="browser-title" onCancel={(event) => { event.preventDefault(); setBrowsing(false); }}>
        <div className="section-heading"><div><span className="eyebrow">GET STARTED</span><h3 id="browser-title">Choose a workspace</h3><p>Select the local directory where you want to work.</p></div><button className="text-button" onClick={() => setBrowsing(false)}>Close</button></div>
        <p className="notice">Copilot runs with your account and permissions. A workspace is not a sandbox.</p>
        {browseError && <div role="alert" className="error">{browseError} <button className="text-button" onClick={() => void browse(failedBrowsePath.current)}>Retry</button></div>}
        {directory && <>
          <div className="directory-path"><FolderOpen size={16} /><span className="path">{directory.path}</span><button className="text-button" onClick={() => void browse(directory.parent)} disabled={directory.path === directory.parent}>Go up</button></div>
          <ul className="directories">{directory.directories.map((entry) => <li key={entry.path}><button onClick={() => void browse(entry.path)}><FolderOpen size={16} />{entry.name}<span>›</span></button></li>)}</ul>
          <div className="browser-actions"><button className="primary" onClick={() => { setWorkspace(directory.path); setBrowsing(false); }}>Use this workspace</button>
            <button className="secondary" disabled={busy || !connected} onClick={() => {
              setWorkspace(directory.path); setBrowsing(false); void action("/api/session", "POST", { cwd: directory.path });
            }}>Start session here</button></div>
        </>}
      </dialog>}
    </main>
  );
}

function ToolActivity({ text }: { text: string }) {
  let title = "Tool activity";
  let status = "";
  try {
    const data: unknown = JSON.parse(text);
    if (isRecord(data)) {
      if (typeof data.title === "string") title = data.title;
      if (typeof data.status === "string") status = data.status.replaceAll("_", " ");
    }
  } catch {
    // Keep unstructured tool output available below.
  }
  return <details className="tool-activity"><summary><span>{title}</span><small>{status}</small></summary><pre>{text}</pre></details>;
}

function ConfigControls({ state, disabled, change }: { state: SessionState; disabled: boolean; change: (id: string, value: string) => void }) {
  const options = state.configOptions.filter((option) => option.type === "select" && (option.category === "model" || option.category === "mode"));
  const legacyMode = !options.some((option) => option.category === "mode") ? state.modes : null;
  return <div className="composer-config">
    {options.map((option) => {
      if (option.type !== "select") return null;
      const values = option.options.flatMap((entry) => "options" in entry ? entry.options : [entry]);
      const description = values.find((entry) => entry.value === option.currentValue)?.description ?? undefined;
      return <label key={option.id}><span className="config-label">{option.name}</span>
        <select value={option.currentValue} disabled={disabled} title={description} aria-description={description} onChange={(event) => {
          const value = event.target.value;
          const selected = values.find((entry) => entry.value === value);
          if (option.category === "mode" || window.confirm(`Change ${option.name} to ${selected?.name ?? value}? ${selected?.description ?? ""}`)) change(option.id, value);
        }}>
          {values.map((entry, index) => <option key={`${entry.value}-${index}`} value={entry.value}>{entry.name}</option>)}
        </select>
      </label>;
    })}
    {legacyMode && <label><span className="config-label">Mode</span>
      <select value={legacyMode.currentModeId} disabled={disabled} onChange={(event) => {
        change("legacy-mode", event.target.value);
      }}>
        {legacyMode.availableModes.map((mode) => <option key={mode.id} value={mode.id}>{mode.name}</option>)}
      </select>
    </label>}
    {!options.some((option) => option.category === "model") && <span className="config-unavailable">Model selection unavailable</span>}
    {!options.some((option) => option.category === "mode") && !legacyMode && <span className="config-unavailable">Mode selection unavailable</span>}
  </div>;
}

function SessionInfo({ state }: { state: SessionState }) {
  const permissions = state.configOptions.find((option) => option.type === "select" && option.category === "permissions");
  const model = state.configOptions.find((option) => option.type === "select" && option.category === "model");
  const selectedModel = model?.type === "select"
    ? model.options.flatMap((entry) => "options" in entry ? entry.options : [entry]).find((entry) => entry.value === model.currentValue)?.name ?? model.currentValue
    : null;
  return <section className="config">
    {selectedModel && <span className="session-model">Model selected: {selectedModel}</span>}
    {permissions?.type === "select" && <span>CLI permissions: {permissions.options.flatMap((entry) => "options" in entry ? entry.options : [entry]).find((entry) => entry.value === permissions.currentValue)?.name ?? permissions.currentValue}</span>}
    {state.contextUsage && state.contextUsage.size > 0 && <div className="context-usage">
      <label htmlFor="context-usage">Context</label>
      <progress id="context-usage" value={state.contextUsage.used} max={state.contextUsage.size} aria-label="Context window usage" />
      <span>{new Intl.NumberFormat().format(state.contextUsage.used)} / {new Intl.NumberFormat().format(state.contextUsage.size)} tokens</span>
    </div>}
    {state.promptPending && <span className="agent-activity" role="status">
      {state.interactions.length > 0 ? "Needs attention" : <><span className="activity-spinner" aria-hidden="true" /> Working</>}
    </span>}
  </section>;
}

function Clarification({ interaction, disabled, submit }: {
  interaction: Extract<SessionState["interactions"][number], { kind: "form" }>;
  disabled: boolean;
  submit: (value: unknown) => void;
}) {
  const rawSchema = "requestedSchema" in interaction.request ? interaction.request.requestedSchema : null;
  const properties = isRecord(rawSchema) && isRecord(rawSchema.properties) ? rawSchema.properties : {};
  const required = isRecord(rawSchema) && Array.isArray(rawSchema.required) ? rawSchema.required : [];
  const fields = Object.entries(properties);
  const [values, setValues] = useState<Record<string, FormValue>>(() => {
    const defaults: Record<string, FormValue> = {};
    for (const [name, field] of fields) {
      if (!isRecord(field)) continue;
      const value = field.default;
      if (typeof value === "string" || typeof value === "boolean" || typeof value === "number" || (Array.isArray(value) && value.every((item) => typeof item === "string"))) defaults[name] = value;
      else if (field.type === "array" && required.includes(name)) defaults[name] = [];
    }
    return defaults;
  });
  const [customValues, setCustomValues] = useState<Record<string, string>>({});
  const supported = fields.every(([, field]) => {
    if (!isRecord(field) || !["string", "number", "integer", "boolean", "array"].includes(String(field.type))) return false;
    if (field.type !== "array") return true;
    return isRecord(field.items) && (Array.isArray(field.items.enum) || Array.isArray(field.items.anyOf));
  });
  function update(name: string, value: FormValue) {
    setValues((current) => ({ ...current, [name]: value }));
  }
  function remove(name: string) {
    setValues((current) => {
      const next = { ...current };
      delete next[name];
      return next;
    });
  }
  function submitForm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const content: Record<string, FormValue> = { ...values };
    const freeTextFields: string[] = [];
    for (const [name, raw] of fields) {
      const customValue = customValues[name] ?? "";
      if (!isRecord(raw) || !customValue.trim()) continue;
      if (raw.type === "array") {
        content[name] = [...(Array.isArray(values[name]) ? values[name] as string[] : []), customValue];
      } else {
        content[name] = customValue;
      }
      freeTextFields.push(name);
    }
    submit({ action: "accept", content, ...(freeTextFields.length ? { freeTextFields } : {}) });
  }
  return <section className="interaction">
    <h2>Copilot has a question</h2>
    <p>{interaction.request.message}</p>
    {!supported && <p role="alert">This form contains unsupported fields. Decline or cancel the request.</p>}
    <form onSubmit={submitForm}>
      {supported && fields.map(([name, raw]) => {
          if (!isRecord(raw)) return null;
          const label = typeof raw.title === "string" ? raw.title : name;
          const enumValues = Array.isArray(raw.enum) ? raw.enum.filter((item): item is string => typeof item === "string") : [];
          const choices = Array.isArray(raw.oneOf) ? raw.oneOf.flatMap((item) => isRecord(item) && typeof item.const === "string" ? [{ value: item.const, label: typeof item.title === "string" ? item.title : item.const }] : []) : enumValues.map((value, index) => ({ value, label: Array.isArray(raw.enumNames) && typeof raw.enumNames[index] === "string" ? raw.enumNames[index] : value }));
          const isRequired = required.includes(name);
          const arrayItems = raw.type === "array" && isRecord(raw.items) ? raw.items : null;
          const arrayChoices = arrayItems && Array.isArray(arrayItems.enum)
            ? arrayItems.enum.filter((item): item is string => typeof item === "string").map((value) => ({ value, label: value }))
            : arrayItems && Array.isArray(arrayItems.anyOf)
              ? arrayItems.anyOf.flatMap((item) => isRecord(item) && typeof item.const === "string" ? [{ value: item.const, label: typeof item.title === "string" ? item.title : item.const }] : [])
              : [];
          const hasArrayChoices = Boolean(arrayItems && (Array.isArray(arrayItems.enum) || Array.isArray(arrayItems.anyOf)));
          const hasCustomValue = Boolean(customValues[name]?.trim());
          const fieldId = `clarification-${interaction.id}-${name}`;
          return <div className="interaction-field" key={name}>
            <label htmlFor={fieldId}>{label}</label>
            {typeof raw.description === "string" && <small>{raw.description}</small>}
            {raw.type === "array" && hasArrayChoices ? (
              <select id={fieldId} multiple value={Array.isArray(values[name]) ? values[name] as string[] : []} required={typeof raw.minItems === "number" && raw.minItems > 0 && !hasCustomValue} onChange={(event) => update(name, Array.from(event.target.selectedOptions, (option) => option.value))}>
                {arrayChoices.map((choice) => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
              </select>
            ) : raw.type === "array" ? <span>Unsupported array field</span>
              : raw.type === "boolean" ? <select id={fieldId} required={isRequired && !hasCustomValue} value={typeof values[name] === "boolean" ? String(values[name]) : ""} onChange={(event) => event.target.value === "" ? remove(name) : update(name, event.target.value === "true")}><option value="">Choose…</option><option value="true">Yes</option><option value="false">No</option></select>
                : choices.length ? <select id={fieldId} required={isRequired && !hasCustomValue} value={String(values[name] ?? "")} onChange={(event) => event.target.value === "" ? remove(name) : update(name, event.target.value)}><option value="">Choose…</option>{choices.map((choice) => <option key={choice.value} value={choice.value}>{choice.label}</option>)}</select>
                  : <input id={fieldId} required={isRequired} type={raw.type === "number" || raw.type === "integer" ? "number" : "text"} step={raw.type === "integer" ? 1 : "any"} value={String(values[name] ?? "")} onChange={(event) => {
                    if ((raw.type === "number" || raw.type === "integer") && event.target.value === "") remove(name);
                    else update(name, raw.type === "number" || raw.type === "integer" ? Number(event.target.value) : event.target.value);
                  }} />}
            {(raw.type === "boolean" || choices.length > 0 || hasArrayChoices) && <div className="interaction-other">
              <label htmlFor={`${fieldId}-other`}>Other answer for {label}</label>
              <input id={`${fieldId}-other`} type="text" placeholder="Enter your own answer" value={customValues[name] ?? ""} onChange={(event) => setCustomValues((current) => ({ ...current, [name]: event.target.value }))} />
            </div>}
          </div>;
      })}
      <div className="interaction-actions">
        {supported && <button type="submit" disabled={disabled}>Submit</button>}
        <button type="button" disabled={disabled} onClick={() => submit({ action: "decline" })}>Decline</button>
        <button type="button" disabled={disabled} onClick={() => submit({ action: "cancel" })}>Cancel question</button>
      </div>
    </form>
  </section>;
}

