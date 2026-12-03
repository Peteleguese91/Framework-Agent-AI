interface MarkdownViewProps {
  text: string;
}

export function MarkdownView({ text }: MarkdownViewProps) {
  return (
    <div className="markdown-view" style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
      {text}
    </div>
  );
}
