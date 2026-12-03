// The Whagons command-key mark (same glyph as public/favicon.svg).
export function BrandMark({ size = 24 }: { size?: number }) {
  return (
    <span className="brandMark" style={{ width: size, height: size }} aria-hidden="true">
      <svg viewBox="0 0 24 24" width={size * 0.62} height={size * 0.62} fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
        <path d="M18 9a3 3 0 1 0-3-3v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3Z" />
      </svg>
    </span>
  );
}
