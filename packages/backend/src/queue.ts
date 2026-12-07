import { SessionManager } from "./session.js";
import { canonicalDirectory, TaskError, TaskStore } from "./tasks.js";

type QueueTask = { id: string; name: string; prompt: string };
const planModeIds = ["https://agentclientprotocol.com/protocol/session-modes#plan", "plan"];

export type QueueState = {
  revision: number;
  status: "idle" | "running" | "stopping" | "failed" | "completed";
  directory: string | null;
  current: { id: string; name: string } | null;
  phase: "starting" | "working" | "waiting" | null;
  completed: number;
  total: number;
  error: string | null;
};

export class TaskQueue {
  private state: QueueState = {
    revision: 0, status: "idle", directory: null, current: null,
    phase: null, completed: 0, total: 0, error: null,
  };
  private tasks: QueueTask[] = [];
  private generation = 0;
  private stoppingSession: Promise<void> | null = null;
  private configOperation: symbol | null = null;
  private subscribers = new Set<(state: QueueState) => void>();

  constructor(private readonly manager: SessionManager, private readonly store: TaskStore) {
    manager.subscribe((session) => {
      if (this.state.status === "running" && session.status === "failed") {
        this.fail(session.error ?? "The session failed");
      }
    });
  }

  snapshot(): QueueState {
    return structuredClone(this.state);
  }

  subscribe(listener: (state: QueueState) => void): () => void {
    this.subscribers.add(listener);
    listener(this.snapshot());
    return () => this.subscribers.delete(listener);
  }

  private publish(): void {
    this.state.revision++;
    const snapshot = this.snapshot();
    for (const listener of this.subscribers) listener(snapshot);
  }

  isActive(): boolean {
    return this.state.status === "running" || this.state.status === "stopping";
  }

  isLocked(directory: string): boolean {
    return this.isActive() && this.state.directory === directory;
  }

  async start(cwd: unknown, taskId?: string): Promise<void> {
    const directory = await canonicalDirectory(cwd);
    if (this.isActive()) throw new TaskError("A task queue is already running", 409);
    if (this.manager.snapshot().status === "stopping") throw new TaskError("The session is stopping; try again", 409);
    let tasks: ReturnType<TaskStore["list"]>;
    if (taskId === undefined) {
      tasks = this.store.list(directory).filter((task) => task.status === "open");
    } else {
      const task = this.store.get(taskId);
      if (task.directory !== directory) throw new TaskError("Task not found in this workspace", 404);
      if (task.status !== "open") throw new TaskError("Task is not open", 409);
      tasks = [task];
    }
    if (!tasks.length) throw new TaskError("There are no open tasks in this workspace", 400);
    this.tasks = tasks.map(({ id, name, prompt }) => ({ id, name, prompt }));
    this.state = {
      revision: this.state.revision, status: "running", directory, current: null,
      phase: "starting", completed: 0, total: tasks.length, error: null,
    };
    const generation = ++this.generation;
    this.publish();
    void this.runCurrent(generation);
  }

  private async runCurrent(generation: number): Promise<void> {
    const task = this.tasks[this.state.completed];
    if (!task || !this.state.directory) return;
    try {
      this.state.current = { id: task.id, name: task.name };
      this.state.phase = "starting";
      this.publish();
      this.store.update(task.id, { status: "in-progress" });
      if (this.manager.snapshot().status !== "idle") await this.stopSession();
      if (generation !== this.generation) return;
      await this.manager.start(this.state.directory);
      if (generation !== this.generation) return;
      await this.selectPlanMode();
      if (generation !== this.generation) return;
      this.state.phase = "working";
      this.publish();
      const outcome = await this.manager.prompt(task.prompt);
      if (generation !== this.generation) return;
      if (outcome !== "completed") {
        this.fail(this.manager.snapshot().error ?? `Task prompt ${outcome}`);
        return;
      }
      this.state.phase = "waiting";
      this.publish();
    } catch (error) {
      if (generation === this.generation) this.fail(error instanceof Error ? error.message : String(error));
    }
  }

  private async selectPlanMode(): Promise<void> {
    const state = this.manager.snapshot();
    const option = state.configOptions.find((entry) => entry.type === "select" && entry.category === "mode");
    if (option?.type === "select") {
      const values = option.options.flatMap((entry) => "options" in entry ? entry.options : [entry]);
      const plan = planModeIds.find((id) => values.some((entry) => entry.value === id));
      if (plan) {
        if (option.currentValue !== plan) await this.manager.setConfig(option.id, plan);
        const updated = this.manager.snapshot().configOptions.find((entry) => entry.id === option.id);
        if (updated?.type !== "select" || updated.currentValue !== plan) throw new Error("Agent did not select Plan mode");
        return;
      }
    }
    const plan = planModeIds.find((id) => state.modes?.availableModes.some((mode) => mode.id === id));
    if (!plan || !state.modes) throw new Error("Plan mode is unavailable");
    if (state.modes.currentModeId !== plan) await this.manager.setConfig("legacy-mode", plan);
    if (this.manager.snapshot().modes?.currentModeId !== plan) throw new Error("Agent did not select Plan mode");
  }

  observePrompt(prompt: Promise<"completed" | "cancelled" | "failed">): void {
    const generation = this.generation;
    void prompt.then((outcome) => {
      if (generation === this.generation && this.state.status === "running" && outcome !== "completed") {
        this.fail(this.manager.snapshot().error ?? `Task prompt ${outcome}`);
      }
    }).catch((error: unknown) => {
      if (generation === this.generation && this.state.status === "running") {
        this.fail(error instanceof Error ? error.message : String(error));
      }
    });
  }

  async configure(id: string, value: string): Promise<void> {
    if (this.state.phase === "starting" || this.configOperation) throw new TaskError("Task session configuration is busy", 409);
    const operation = Symbol();
    this.configOperation = operation;
    try {
      await this.manager.setConfig(id, value);
    } finally {
      if (this.configOperation === operation) this.configOperation = null;
    }
  }

  async executePlan(id: string, mode: "interactive" | "autopilot"): Promise<void> {
    if (this.state.status !== "running" || this.state.phase !== "waiting" || this.configOperation) {
      throw new TaskError("Task session is not ready for plan execution", 409);
    }
    const operation = Symbol();
    this.configOperation = operation;
    try {
      const { prompt } = await this.manager.executePlan(id, mode);
      this.observePrompt(prompt);
    } finally {
      if (this.configOperation === operation) this.configOperation = null;
    }
  }

  complete(): void {
    const session = this.manager.snapshot();
    if (this.state.status !== "running" || this.state.phase !== "waiting" || !this.state.current ||
        session.status !== "ready" || session.promptPending || session.planActionPending || session.interactions.length || this.configOperation) {
      throw new TaskError("The current task is not ready to complete", 409);
    }
    try {
      this.store.update(this.state.current.id, { status: "done" });
      this.state.completed++;
      if (this.state.completed === this.state.total) {
        this.state.status = "completed";
        this.state.phase = null;
        this.publish();
        return;
      }
      this.state.phase = "starting";
      this.publish();
      void this.runCurrent(this.generation);
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  private fail(message: string): void {
    if (this.state.status !== "running") return;
    ++this.generation;
    this.configOperation = null;
    this.state.status = "failed";
    this.state.phase = null;
    this.state.error = message;
    this.publish();
  }

  async stop(): Promise<void> {
    if (this.state.status !== "running") throw new TaskError("No task queue is running", 409);
    ++this.generation;
    this.configOperation = null;
    this.state.status = "stopping";
    this.state.phase = null;
    this.publish();
    try {
      await this.stopSession();
      this.state.status = "idle";
      this.publish();
    } catch (error) {
      this.state.status = "failed";
      this.state.error = error instanceof Error ? error.message : String(error);
      this.publish();
      throw error;
    }
  }

  private async stopSession(): Promise<void> {
    if (!this.stoppingSession) {
      this.stoppingSession = this.manager.stop();
    }
    const stopping = this.stoppingSession;
    try {
      await stopping;
    } finally {
      if (this.stoppingSession === stopping) this.stoppingSession = null;
    }
  }
}
