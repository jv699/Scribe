/** A red trash can. Whoever shows it asks before deleting anything. */
import { IconButton } from "./IconAction.tsx";

const TRASH_CAN = "M4 7h16M9 7V4h6v3M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13M10 11v6M14 11v6";

export function DeleteButton({ label, disabled, onClick }: { label: string; disabled: boolean; onClick: () => void }) {
  return <IconButton label={label} icon={TRASH_CAN} danger disabled={disabled} onClick={onClick} />;
}
