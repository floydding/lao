
# Overall

LAO (local agent orchestrator) is a small piece of software that runs locally to leverage all existing agents and tools to execute tasks.

LAO leverages the agent client protocol to interact with the agent locally and surface the interraction through the UI for user to send prompts or instructions.

# Workflow

A user starts with selecting a local directory in the workspace browser modal. This is where agent will start a session.

A user can also create and sort tasks for the given directory.

A user can either start a regular session or start the task queue, which sequentially runs open tasks in order. Starting the queue switches to Session and replaces the current session. Each task starts in a fresh session with the Auto model and Plan mode. Completing a task marks it done and immediately starts the next task in a new session; after the last task, the final session remains open.

## Task

A task should contain below fields
- name: text
- order: number
- prompt: text
- status: open, in-progress, or done (defaults to open)

Tasks are stored in local SQLite per canonical directory. The backend tasks API supports creating, listing, reading, updating, deleting, and reordering tasks. Order is zero-based, contiguous, and managed per directory by the server. Reordering supplies the complete ordered list of task IDs.

The dark workspace interface supports browsing directories, creating and editing tasks in a modal, managing their status manually, and copying a task prompt into a regular session's composer without running it. Done tasks are hidden from the list but remain stored and accessible through the API. Regular sessions start with the agent's Auto model and allow model changes afterward. The session interface displays the selected model, reported context-window usage, streamed agent messages, tool activity, permission requests, and clarification forms. Queue tasks wait for explicit completion after their prompt finishes; the queue locks workspace task edits while running and stops on failure or request.

Directory inputs must be existing absolute directories; symbolic links are resolved to their real paths. If a directory is removed, its tasks cannot be listed or reordered by directory until it exists again, but individual tasks remain accessible by ID.
