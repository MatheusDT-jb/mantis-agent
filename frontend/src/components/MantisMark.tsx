/** The Mantis mark (same artwork as assets/mantis-logo.svg and the favicon): a mantis head on the product navy. */
export function MantisMark({ size = 22, title }: { size?: number; title?: string }) {
  return (
    <svg className="mantis-mark" width={size} height={size} viewBox="38 28 144 144" role={title ? 'img' : undefined}
      aria-hidden={title ? undefined : true} aria-label={title}>
      <circle cx="110" cy="100" r="72" fill="#0b3d91" />
      <path d="M96 64 C 90 46, 80 36, 66 32" fill="none" stroke="#7ee2a0" strokeWidth="6" strokeLinecap="round" />
      <path d="M124 64 C 130 46, 140 36, 154 32" fill="none" stroke="#7ee2a0" strokeWidth="6" strokeLinecap="round" />
      <path d="M68 72 L152 72 L110 146 Z" fill="#3fb950" stroke="#1a7f37" strokeWidth="3" strokeLinejoin="round" />
      <circle cx="76" cy="76" r="15" fill="#7ee2a0" stroke="#1a7f37" strokeWidth="3" />
      <circle cx="144" cy="76" r="15" fill="#7ee2a0" stroke="#1a7f37" strokeWidth="3" />
      <circle cx="79" cy="77" r="6" fill="#0b2a5c" />
      <circle cx="141" cy="77" r="6" fill="#0b2a5c" />
      <path d="M100 118 L110 130 L120 118" fill="none" stroke="#1a7f37" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}
