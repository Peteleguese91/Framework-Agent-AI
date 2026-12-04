import { Icon, addCollection } from "@iconify/react";
import flatColorIcons from "@iconify-json/flat-color-icons/icons.json";

addCollection(flatColorIcons);

interface TechIconProps {
  name: string;
  size?: number;
  className?: string;
}

export function TechIcon({ name, size = 20, className }: TechIconProps) {
  return (
    <Icon
      icon={`flat-color-icons:${name}`}
      width={size}
      height={size}
      className={className}
      aria-hidden="true"
    />
  );
}
