import React, { useEffect, useState, type FormEvent } from "react";
import type { SessionState } from "../../backend/src/session";

type Directory = { path: string; parent: string; directories: Array<{ name: string; path: string }> };
type FormValue = string | number | boolean | string[];

async function request<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(path, {
    method,
    ...(method !== "GET" ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) } : {}),
  });
  const data: unknown = await response.json();
  if (!response.ok) {
    throw new Error(isRecord(data) && typeof data.error === "string" ? data.error : `Request failed (${response.status})`);
  }
  return data as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function App() {
  const [state, setState] = useState<SessionState | null>(null);
  const [connected, setConnected] = useState(false);
  const [directory, setDirectory] = useState<Directory | null>(null);
  const [error, setError] = useState("");
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const stream = new EventSource("/api/events");
    stream.onopen = () => setConnected(true);
    stream.onerror = () => setConnected(false);
    stream.addEventListener("state", (event: MessageEvent<string>) => {
      setState(JSON.parse(event.data) as SessionState);
    });
    void browse();
    return () => stream.close();
  }, []);

  async function browse(path?: string) {
    try {
      const query = path ? `?path=${encodeURIComponent(path)}` : "";
      setDirectory(await request<Directory>(`/api/directories${query}`));
      setError("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }

  async function action(path: string, method = "POST", body?: unknown) {
    setError("");
    setBusy(true);
    try {
      await request(path, method, body);
      return true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function sendPrompt(event: FormEvent) {
    event.preventDefault();
    if (await action("/api/prompt", "POST", { text: prompt })) setPrompt("");
  }

  return (
    <main>
      <header>
        <div><h1>Lao</h1><p>Local Copilot session</p></div>
        <span role="status" className={connected ? "connected" : "disconnected"}>{connected ? "Connected" : "Reconnecting…"}</span>
      </header>
      {(error || state?.error) && <p role="alert" className="error">{error || state?.error}</p>}
      {!state || state.status === "idle" || state.status === "failed" ? (
        <section>
          <h2>Choose a workspace</h2>
          <p>Copilot runs on this computer with your account and permissions. A workspace is not a sandbox.</p>
          {directory && <>
            <p className="path">{directory.path}</p>
            <button type="button" onClick={() => void browse(directory.parent)} disabled={directory.path === directory.parent}>Parent directory</button>
            <ul className="directories">
              {directory.directories.map((entry) => <li key={entry.path}><button type="button" onClick={() => void browse(entry.path)}>{entry.name}/</button></li>)}
            </ul>
            <button type="button" disabled={busy || !connected} onClick={() => {
              if (window.confirm(`Start Copilot in ${directory.path}? The agent may read files and request permission to make changes.`)) {
                void action("/api/session", "POST", { cwd: directory.path });
              }
            }}>Start session here</button>
          </>}
        </section>
      ) : state.status === "starting" || state.status === "stopping" ? (
        <section><p role="status">{state.status === "starting" ? `Starting Copilot in ${state.cwd}…` : "Stopping session…"}</p>{state.status === "starting" && <button onClick={() => void action("/api/session", "DELETE")}>Stop</button>}</section>
      ) : (
        <>
          <section className="session-bar">
            <div><strong>Workspace:</strong> <span className="path">{state.cwd}</span></div>
            <button type="button" disabled={busy} onClick={() => {
              if (window.confirm("Stop the session? Its conversation will not be restored.")) void action("/api/session", "DELETE");
            }}>Stop session</button>
          </section>
          <ConfigControls state={state} disabled={busy || !connected} change={(id, value) => void action("/api/config", "POST", { id, value })} />
          <section className="conversation" aria-label="Conversation" aria-live="polite">
            {state.transcript.length === 0 && <p>Send a prompt to begin.</p>}
            {state.transcript.map((entry, index) => (
              <article key={index} className={entry.kind}>
                <strong>{entry.kind === "user" ? "You" : entry.kind === "agent" ? "Copilot" : "Tool activity"}</strong>
                <pre>{entry.text}</pre>
              </article>
            ))}
          </section>
          {state.interactions.map((interaction) => interaction.kind === "permission" ? (
            <section className="interaction" key={interaction.id}>
              <h2>Permission requested</h2>
              <p>Review the operation and full details before choosing. Always-allow choices may reduce future oversight.</p>
              <pre>{JSON.stringify(interaction.request.toolCall, null, 2)}</pre>
              {interaction.request.options.map((option) => (
                <button key={option.optionId} disabled={busy || !connected} onClick={() => void action("/api/interaction", "POST", { id: interaction.id, value: option.optionId })}>
                  {option.name} ({option.kind})
                </button>
              ))}
            </section>
          ) : <Clarification key={interaction.id} interaction={interaction} disabled={busy || !connected} submit={(value) => void action("/api/interaction", "POST", { id: interaction.id, value })} />)}
          <form onSubmit={(event) => void sendPrompt(event)}>
            <label htmlFor="prompt">Message Copilot</label>
            <textarea id="prompt" value={prompt} onChange={(event) => setPrompt(event.target.value)} disabled={busy || !connected || state.promptPending} rows={4} />
            <div className="actions">
              <button type="submit" disabled={busy || !connected || state.promptPending || !prompt.trim()}>Send</button>
              {state.promptPending && <button type="button" disabled={busy || !connected} onClick={() => void action("/api/cancel")}>Cancel prompt</button>}
              <span role="status">{state.promptPending ? `Working${state.foreground ? `: ${state.foreground}` : "…"}` : "Ready"}</span>
            </div>
          </form>
        </>
      )}
    </main>
  );
}

function ConfigControls({ state, disabled, change }: { state: SessionState; disabled: boolean; change: (id: string, value: string) => void }) {
  const options = state.configOptions.filter((option) => option.type === "select" && (option.category === "model" || option.category === "mode"));
  const legacyMode = !options.some((option) => option.category === "mode") ? state.modes : null;
  const permissions = state.configOptions.find((option) => option.type === "select" && option.category === "permissions");
  return <section className="config">
    {options.map((option) => {
      if (option.type !== "select") return null;
      const values = option.options.flatMap((entry) => "options" in entry ? entry.options : [entry]);
      return <label key={option.id}>{option.name}
        <select value={option.currentValue} disabled={disabled} onChange={(event) => {
          const value = event.target.value;
          const selected = values.find((entry) => entry.value === value);
          if (window.confirm(`Change ${option.name} to ${selected?.name ?? value}? ${selected?.description ?? ""}`)) change(option.id, value);
        }}>
          {values.map((entry, index) => <option key={`${entry.value}-${index}`} value={entry.value}>{entry.name}</option>)}
        </select>
        <small>{values.find((entry) => entry.value === option.currentValue)?.description}</small>
      </label>;
    })}
    {legacyMode && <label>Mode
      <select value={legacyMode.currentModeId} disabled={disabled} onChange={(event) => {
        if (window.confirm(`Change mode to ${event.target.selectedOptions[0].text}? Some modes may reduce permission prompts.`)) change("legacy-mode", event.target.value);
      }}>
        {legacyMode.availableModes.map((mode) => <option key={mode.id} value={mode.id}>{mode.name}</option>)}
      </select>
    </label>}
    {!options.some((option) => option.category === "model") && <span>Model selection unavailable</span>}
    {!options.some((option) => option.category === "mode") && !legacyMode && <span>Mode selection unavailable</span>}
    {permissions?.type === "select" && <span>CLI permissions: {permissions.options.flatMap((entry) => "options" in entry ? entry.options : [entry]).find((entry) => entry.value === permissions.currentValue)?.name ?? permissions.currentValue}</span>}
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
  return <section className="interaction">
    <h2>Copilot has a question</h2>
    <p>{interaction.request.message}</p>
    {!supported ? <p role="alert">This form contains unsupported fields. Decline or cancel the request.</p> : (
      <form onSubmit={(event) => { event.preventDefault(); submit({ action: "accept", content: values }); }}>
        {fields.map(([name, raw]) => {
          if (!isRecord(raw)) return null;
          const label = typeof raw.title === "string" ? raw.title : name;
          const enumValues = Array.isArray(raw.enum) ? raw.enum.filter((item): item is string => typeof item === "string") : [];
          const choices = Array.isArray(raw.oneOf) ? raw.oneOf.flatMap((item) => isRecord(item) && typeof item.const === "string" ? [{ value: item.const, label: typeof item.title === "string" ? item.title : item.const }] : []) : enumValues.map((value, index) => ({ value, label: Array.isArray(raw.enumNames) && typeof raw.enumNames[index] === "string" ? raw.enumNames[index] : value }));
          const isRequired = required.includes(name);
          return <label key={name}>{label}{typeof raw.description === "string" && <small>{raw.description}</small>}
            {raw.type === "array" && isRecord(raw.items) && Array.isArray(raw.items.enum) ? (
              <select multiple value={Array.isArray(values[name]) ? values[name] as string[] : []} required={typeof raw.minItems === "number" && raw.minItems > 0} onChange={(event) => update(name, Array.from(event.target.selectedOptions, (option) => option.value))}>
                {raw.items.enum.filter((item): item is string => typeof item === "string").map((item) => <option key={item} value={item}>{item}</option>)}
              </select>
            ) : raw.type === "array" && isRecord(raw.items) && Array.isArray(raw.items.anyOf) ? (
              <select multiple value={Array.isArray(values[name]) ? values[name] as string[] : []} required={typeof raw.minItems === "number" && raw.minItems > 0} onChange={(event) => update(name, Array.from(event.target.selectedOptions, (option) => option.value))}>
                {raw.items.anyOf.flatMap((item) => isRecord(item) && typeof item.const === "string" ? [<option key={item.const} value={item.const}>{typeof item.title === "string" ? item.title : item.const}</option>] : [])}
              </select>
            ) : raw.type === "array" ? <span>Unsupported array field</span>
              : raw.type === "boolean" ? <select required={isRequired} value={typeof values[name] === "boolean" ? String(values[name]) : ""} onChange={(event) => event.target.value === "" ? remove(name) : update(name, event.target.value === "true")}><option value="">Choose…</option><option value="true">Yes</option><option value="false">No</option></select>
                : choices.length ? <select required={isRequired} value={String(values[name] ?? "")} onChange={(event) => event.target.value === "" ? remove(name) : update(name, event.target.value)}><option value="">Choose…</option>{choices.map((choice) => <option key={choice.value} value={choice.value}>{choice.label}</option>)}</select>
                  : <input required={isRequired} type={raw.type === "number" || raw.type === "integer" ? "number" : "text"} step={raw.type === "integer" ? 1 : "any"} value={String(values[name] ?? "")} onChange={(event) => {
                    if ((raw.type === "number" || raw.type === "integer") && event.target.value === "") remove(name);
                    else update(name, raw.type === "number" || raw.type === "integer" ? Number(event.target.value) : event.target.value);
                  }} />}
          </label>;
        })}
        <button type="submit" disabled={disabled}>Submit</button>
      </form>
    )}
    <button disabled={disabled} onClick={() => submit({ action: "decline" })}>Decline</button>
    <button disabled={disabled} onClick={() => submit({ action: "cancel" })}>Cancel question</button>
  </section>;
}

