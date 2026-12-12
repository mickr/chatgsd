import { invoke } from "@tauri-apps/api/core";
import { z } from "zod";

const modelStatus = z.object({
  installed: z.boolean(),
  bytes: z.number().int().positive(),
  progress: z.number().int().min(0).max(100).nullable(),
});
export type EvidenceModelStatus = z.infer<typeof modelStatus>;

export interface EvidencePair {
  claim: string;
  passage: string;
}

const verdicts = z.array(z.enum(["supports", "unknown", "contradicts", "tooLong"]));
export type EvidenceVerdict = z.infer<typeof verdicts>[number];
export type EvidenceCheck = (pairs: EvidencePair[]) => Promise<EvidenceVerdict[] | null>;

export async function evidenceModelStatus() {
  const status = modelStatus.safeParse(await invoke<unknown>("evidence_model_status"));
  if (!status.success) throw new Error("Could not read the local evidence model status.");
  return status.data;
}
export const installEvidenceModel = () => invoke<void>("evidence_model_install");
export const removeEvidenceModel = () => invoke<void>("evidence_model_remove");

// No provider fallback. Bounded calls let Stop discard a result and prevent
// the next batch from starting while a local inference is in flight.
export async function checkEvidence(token: string, pairs: EvidencePair[], signal: AbortSignal) {
  const results: EvidenceVerdict[] = [];
  for (let i = 0; i < pairs.length; i += 4) {
    signal.throwIfAborted();
    const batch = pairs.slice(i, i + 4);
    const raw = await invoke<unknown>("evidence_check", { token, pairs: batch });
    signal.throwIfAborted();
    const parsed = verdicts.length(batch.length).safeParse(raw);
    if (!parsed.success) throw new Error("Incomplete local evidence check.");
    results.push(...parsed.data);
  }
  return results;
}
