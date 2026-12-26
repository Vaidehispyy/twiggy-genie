"use client";

interface BrandMarkProps {
  size?: "sm" | "md";
}

/**
 * Original Twiggy Genie icon: a simple bowl with a gentle curl of steam.
 * Marked decorative (`aria-hidden`) because adjacent text always names the brand.
 */
export function BrandMark({ size = "md" }: BrandMarkProps) {
  const px = size === "sm" ? 26 : 36;
  return (
    <span
      className={size === "sm" ? "brand-mark sm" : "brand-mark"}
      aria-hidden="true"
    >
      <svg
        width={px}
        height={px}
        viewBox="0 0 32 32"
        fill="none"
        focusable="false"
      >
        <path
          d="M12 13c-2-4 7-3 6-7-.6-2.4-4.2-1.7-4 1"
          stroke="currentColor"
          strokeWidth="2.1"
          strokeLinecap="round"
        />
        <path
          d="M22 6q.6 3.6 4 4-3.4.5-4 4-.6-3.5-4-4 3.4-.4 4-4Z"
          fill="currentColor"
        />
        <path
          d="M4 16h24c-.7 5.4-5.7 9-12 9S4.7 21.4 4 16Z"
          fill="currentColor"
        />
        <path
          d="M12 27h8"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
        />
      </svg>
    </span>
  );
}
