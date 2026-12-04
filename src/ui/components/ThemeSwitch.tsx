/*
 * From Uiverse.io by nihad-abbasov - https://uiverse.io/nihad-abbasov/smooth-fly-9
 * MIT License, Copyright (c) Galahhad, Galahhad (Galahad), nihad-abbasov (Nihad Abbasov)
 */
interface ThemeSwitchProps {
  isDark: boolean;
  onToggle: () => void;
  size?: number;
  ariaLabel?: string;
  title?: string;
}

export function ThemeSwitch({
  isDark,
  onToggle,
  size = 13,
  ariaLabel = "Cambia tema chiaro/scuro",
  title,
}: ThemeSwitchProps) {
  const scale = size / 13;
  return (
    <label
      className="kiri-fly-switch"
      style={{ transform: `scale(${scale})`, transformOrigin: "right center" }}
      title={title}
    >
      <input
        type="checkbox"
        checked={isDark}
        onChange={onToggle}
        aria-label={ariaLabel}
      />
      <div className="kiri-fly-switch__slider">
        <div className="kiri-fly-switch__circle" />
      </div>
    </label>
  );
}
