/** The parts of a page (a campaign's, the Drafting Table's), across its top: each has an address, so these go places. */
import type { ReactNode } from "react";
import { Sprite, type SpriteProps } from "./Sprite.tsx";

export interface Tab {
  name: string;
  icon: SpriteProps["name"];
  current: boolean;
  onOpen: () => void;
  /** After the name: how the chat that is out of sight stands. */
  mark?: ReactNode;
}

export function Tabs({ label, tabs, disabled = false }: { label: string; tabs: Tab[]; disabled?: boolean }) {
  return (
    <nav className="tabs" aria-label={label}>
      {tabs.map(({ name, icon, current, onOpen, mark }) => (
        <button key={name} type="button" className="tab" aria-current={current ? "page" : undefined} disabled={disabled} onClick={onOpen}>
          <Sprite name={icon} />
          {name}
          {mark}
        </button>
      ))}
    </nav>
  );
}
