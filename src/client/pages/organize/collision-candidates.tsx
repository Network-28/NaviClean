import type { OrganizeCollisionCandidate } from "../../../shared/types";
import { collisionRoleLabel, qualitySummary } from "../../lib/format";
import { rankCollisionCandidates } from "../../lib/organize-collisions";
import type { OrganizePreviewItem } from "./preview";

export function CollisionCandidates({
  item,
  disabled,
  selectedCandidateId,
  onSelect
}: {
  item: OrganizePreviewItem;
  disabled: boolean;
  selectedCandidateId: string;
  onSelect: (candidate: OrganizeCollisionCandidate | null) => void;
}) {
  const candidates = item.collision?.candidates || [];
  const bestCandidateId = rankCollisionCandidates(candidates)?.[0].id;

  return (
    <div className="collision-candidates">
      {candidates.map((candidate) => {
        const selected = selectedCandidateId === candidate.id;

        return (
          <label className="collision-candidate" key={candidate.id}>
            <input
              type="checkbox"
              checked={selected}
              disabled={disabled}
              onChange={() => onSelect(selected ? null : candidate)}
            />
            <div>
              <strong>
                {collisionRoleLabel(candidate)}
                {selected ? (
                  <span className="collision-tag recycle">Recycle</span>
                ) : candidate.id === bestCandidateId && (
                  <span className="collision-tag keep">Best quality</span>
                )}
              </strong>
              <span>{candidate.relativePath}</span>
              <span>{qualitySummary(candidate)}</span>
            </div>
          </label>
        );
      })}
    </div>
  );
}
