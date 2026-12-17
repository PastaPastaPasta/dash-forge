/** Inline code in a plain-text message. Leave unmatched backticks literal. */
export function Ticked({ text, className = 'font-mono' }: { text: string; className?: string }): JSX.Element {
  return (
    <>
      {text.split(/(`[^`\n]+`)/g).map((part, index) =>
        index % 2 === 0 ? part : <code key={index} className={className}>{part.slice(1, -1)}</code>,
      )}
    </>
  )
}
