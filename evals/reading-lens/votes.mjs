// The app's vote over three runs of one sentence, mirrored from `settle_label`
// and `settle_role` in `src-tauri/src/agent/lens.rs`. Change them together.
// A run's mark is a label or role name; null, undefined and "-" all mean none.

const ORDINARY_LABELS = ["recommendation", "support", "reported", "claim", "concluded", "commitment"];
const DRAWN_ROLES = ["main", "cornerstone", "key_fact"];
const SHARED_RUNS = 2;

const given = (marks) => marks.filter((mark) => mark && mark !== "-");
const runsGiving = (marks, wanted) => marks.filter((mark) => mark === wanted).length;

/** The label two runs share, else the first ordinary label any run gave, else null. */
export function settleLabel(marks) {
  const named = given(marks);
  const shared = named.find((label) => runsGiving(named, label) >= SHARED_RUNS);
  return shared ?? ORDINARY_LABELS.find((label) => named.includes(label)) ?? null;
}

/** A sentence two runs gave any drawn role keeps the one they share, else falls back. */
export function settleRole(marks) {
  const votes = DRAWN_ROLES.map((role) => runsGiving(marks, role));
  if (votes.reduce((sum, votesFor) => sum + votesFor, 0) < SHARED_RUNS) return null;
  const shared = DRAWN_ROLES.find((_, index) => votes[index] >= SHARED_RUNS);
  return shared ?? (votes[0] > 0 ? "cornerstone" : "key_fact");
}
