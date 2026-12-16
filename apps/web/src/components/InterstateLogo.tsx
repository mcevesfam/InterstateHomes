export function InterstateMark({
  size = 34,
  className = '',
}: {
  size?: number;
  className?: string;
}) {
  return (
    <img
      src="/brand/interstate-mark.png"
      alt="Interstate Homes"
      width={size}
      height={size}
      className={`shrink-0 object-contain ${className}`.trim()}
    />
  );
}

export function InterstateLogo({
  variant = 'dark',
  width = 176,
  className = '',
}: {
  variant?: 'dark' | 'light';
  width?: number;
  className?: string;
}) {
  return (
    <img
      src={variant === 'dark' ? '/brand/interstate-lockup-white.svg' : '/brand/interstate-lockup-black.svg'}
      alt="Interstate Homes"
      style={{ width: Math.max(width, 160), height: 'auto' }}
      className={`block shrink-0 select-none ${className}`.trim()}
    />
  );
}
