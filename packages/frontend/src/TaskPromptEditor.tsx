import { useEffect, useState } from "react";
import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import { Markdown } from "@tiptap/markdown";
import StarterKit from "@tiptap/starter-kit";
import { Bold, Heading1, Heading2, Heading3, Italic, List, ListOrdered, Redo2, Undo2 } from "lucide-react";

export function TaskPromptEditor({ initialPrompt, onChange }: {
  initialPrompt: string;
  onChange: (prompt: string, hasText: boolean) => void;
}) {
  const [mode, setMode] = useState<"checking" | "rich" | "source">("checking");
  const [source, setSource] = useState(initialPrompt);
  const editor = useEditor({
    extensions: [StarterKit, Markdown],
    content: "",
    editorProps: { attributes: { role: "textbox", "aria-multiline": "true", "aria-labelledby": "task-prompt-label" } },
    onUpdate: ({ editor: current }) => onChange(current.getMarkdown(), Boolean(current.getText().trim())),
  });
  const toolbar = useEditorState({
    editor,
    selector: ({ editor: current }) => current ? {
      bold: current.isActive("bold"),
      italic: current.isActive("italic"),
      heading1: current.isActive("heading", { level: 1 }),
      heading2: current.isActive("heading", { level: 2 }),
      heading3: current.isActive("heading", { level: 3 }),
      bulletList: current.isActive("bulletList"),
      orderedList: current.isActive("orderedList"),
      undo: current.can().undo(),
      redo: current.can().redo(),
    } : null,
  });

  useEffect(() => {
    if (!editor) return;
    try {
      const markdown = editor.markdown;
      if (!markdown || markdown.serialize(markdown.parse(initialPrompt)) !== initialPrompt) {
        setMode("source");
        return;
      }
      editor.commands.setContent(initialPrompt, { contentType: "markdown", emitUpdate: false });
      setMode(editor.getMarkdown() === initialPrompt ? "rich" : "source");
    } catch (error) {
      console.error("Could not safely open the task prompt in the rich editor:", error);
      setMode("source");
    }
  }, [editor, initialPrompt]);

  return <div className="task-prompt">
    <span id="task-prompt-label" className="task-prompt-label">Prompt</span>
    {mode === "source" ? <>
      <p className="task-prompt-hint">This prompt cannot be safely converted to rich text. Edit its Markdown source instead.</p>
      <textarea aria-labelledby="task-prompt-label" rows={6} value={source} onChange={(event) => {
        const value = event.target.value;
        setSource(value);
        onChange(value, Boolean(value.trim()));
      }} />
    </> : mode === "rich" && editor && <div className="task-editor">
      <div className="task-editor-toolbar" role="toolbar" aria-label="Prompt formatting">
        <button type="button" aria-label="Bold" title="Bold" aria-pressed={toolbar?.bold} onMouseDown={(event) => event.preventDefault()} onClick={() => editor.chain().focus().toggleBold().run()}><Bold size={16} /></button>
        <button type="button" aria-label="Italic" title="Italic" aria-pressed={toolbar?.italic} onMouseDown={(event) => event.preventDefault()} onClick={() => editor.chain().focus().toggleItalic().run()}><Italic size={16} /></button>
        <button type="button" aria-label="Heading 1" title="Heading 1" aria-pressed={toolbar?.heading1} onMouseDown={(event) => event.preventDefault()} onClick={() => editor.chain().focus().toggleHeading({ level: 1 }).run()}><Heading1 size={16} /></button>
        <button type="button" aria-label="Heading 2" title="Heading 2" aria-pressed={toolbar?.heading2} onMouseDown={(event) => event.preventDefault()} onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}><Heading2 size={16} /></button>
        <button type="button" aria-label="Heading 3" title="Heading 3" aria-pressed={toolbar?.heading3} onMouseDown={(event) => event.preventDefault()} onClick={() => editor.chain().focus().toggleHeading({ level: 3 }).run()}><Heading3 size={16} /></button>
        <button type="button" aria-label="Bulleted list" title="Bulleted list" aria-pressed={toolbar?.bulletList} onMouseDown={(event) => event.preventDefault()} onClick={() => editor.chain().focus().toggleBulletList().run()}><List size={16} /></button>
        <button type="button" aria-label="Numbered list" title="Numbered list" aria-pressed={toolbar?.orderedList} onMouseDown={(event) => event.preventDefault()} onClick={() => editor.chain().focus().toggleOrderedList().run()}><ListOrdered size={16} /></button>
        <button type="button" aria-label="Undo" title="Undo" disabled={!toolbar?.undo} onMouseDown={(event) => event.preventDefault()} onClick={() => editor.chain().focus().undo().run()}><Undo2 size={16} /></button>
        <button type="button" aria-label="Redo" title="Redo" disabled={!toolbar?.redo} onMouseDown={(event) => event.preventDefault()} onClick={() => editor.chain().focus().redo().run()}><Redo2 size={16} /></button>
      </div>
      <EditorContent editor={editor} />
    </div>}
  </div>;
}
