import { useId } from "react";

interface KiriLogoProps {
  size?: number;
}

export function KiriLogo({ size = 24 }: KiriLogoProps) {
  const uid = useId();
  const gradA = `kiri-prism-a-${uid}`;
  const gradB = `kiri-prism-b-${uid}`;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={gradA} x1="14" y1="10" x2="30" y2="54" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#38bdf8" />
          <stop offset="100%" stopColor="#2563eb" />
        </linearGradient>
        <linearGradient id={gradB} x1="28" y1="10" x2="52" y2="54" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#ffb347" />
          <stop offset="100%" stopColor="#ff5e00" />
        </linearGradient>
      </defs>
      <path
        d="M16 12C16 10.9 16.9 10 18 10H24C25.1 10 26 10.9 26 12V52C26 53.1 25.1 54 24 54H18C16.9 54 16 53.1 16 52V12Z"
        fill={`url(#${gradA})`}
      />
      <path
        d="M26 32L44 11C45.2 9.6 47.4 9.8 48.3 11.4L50.8 15.8C51.4 16.9 51.2 18.2 50.3 19.1L36 32L50.3 44.9C51.2 45.8 51.4 47.1 50.8 48.2L48.3 52.6C47.4 54.2 45.2 54.4 44 53L26 32Z"
        fill={`url(#${gradB})`}
        fillOpacity="0.92"
      />
    </svg>
  );
}
