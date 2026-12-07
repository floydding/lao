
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

The dark workspace interface supports browsing directories, creating and editing tasks in a modal, managing their status manually, and copying a task prompt into a regular session's composer without running it. New tasks start open; their status can be changed when editing. Open tasks can be run individually from their row or sequentially through the task queue. Both immediately replace the current session with a fresh Auto-model, Plan-mode session. Individual runs mark the selected task in progress and wait for explicit completion before marking it done, leaving the final session available without starting another task; queue runs continue to the next open task. Both modes lock workspace task edits while running and stop on failure or request. Single-task execution is disabled while a queue is active. Stopped or failed tasks remain in progress and must be reopened before retrying. Done tasks are hidden from the list but remain stored and accessible through the API. Regular sessions start with the agent's Auto model and allow model changes afterward. Mode and model selectors share the chat composer's action row. The session interface displays the selected model, reported context-window usage, streamed agent messages, tool activity, permission requests, and clarification forms.

On mobile, all modals fill the screen and their content scrolls. The session prompt composer stays at the bottom, spans the screen width, and uses a single compact action row with truncated selected values and icon-only Send and Cancel buttons. Full model and mode names remain available in the selection menus. The composer and new/edit task modal inputs use 16px text to prevent automatic focus zoom while preserving pinch-to-zoom.

In the chat composer, Enter inserts a newline and Shift+Enter sends the prompt. Tab cycles to the next available mode and Shift+Tab cycles to the previous mode, keeping focus in the composer. Sending by keyboard or the Send button keeps focus in the input; it becomes read-only while Copilot is working and editable again when ready, without moving focus from another control if the user has navigated away.

LAO asks Copilot to briefly summarize an available saved plan in Plan-mode responses. After a successful Plan-mode response, regular sessions and task runs show Copilot's response and the saved session plan, with choices to execute in autopilot, review and send changes in Plan mode, execute interactively, or do nothing. The choices appear after any completed Plan-mode response, not only after a final plan; pending Copilot questions must be answered first. If there is no readable saved plan, execution is disabled. A changed plan must be reviewed again before execution. Autopilot may automatically approve operations. Task completion remains explicit.

Links in agent responses open in a new tab.

Directory inputs must be existing absolute directories; symbolic links are resolved to their real paths. If a directory is removed, its tasks cannot be listed or reordered by directory until it exists again, but individual tasks remain accessible by ID.

The built app listens on loopback by default. It can optionally listen on a configured Tailscale IPv4 address and accept a specific MagicDNS hostname. Lao has no user authentication, so remote access is intended only for trusted tailnet devices and users; the development frontend remains loopback-only.
