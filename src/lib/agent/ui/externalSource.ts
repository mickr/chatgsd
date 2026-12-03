import { z } from "zod";

const text = (max: number) => z.string().min(1).max(max);
// A link the writer can open or keep in the note: only a web address.
const webAddress = z
  .string()
  .max(2000)
  .refine((value) => {
    try {
      return ["http:", "https:"].includes(new URL(value).protocol);
    } catch {
      return false;
    }
  });

export const MOMENT_KINDS = ["decision", "action", "question", "risk", "change", "quote"] as const;

/** Something the agent read or produced outside the note, and what in it matters to the note. */
export const externalSourceProps = z.object({
  kind: z.enum(["conversation", "pull_request", "ticket", "document", "page", "record"]),
  title: text(300),
  key: text(60).nullable(),
  url: webAddress.nullable(),
  status: text(60).nullable(),
  when: text(80).nullable(),
  people: z.array(text(80)).max(12).nullable(),
  moments: z
    .array(
      z.object({
        kind: z.enum(MOMENT_KINDS),
        text: text(400),
        quote: text(1200).nullable(),
        speaker: text(80).nullable(),
        at: text(40).nullable(),
        owner: text(80).nullable(),
      }),
    )
    .max(20),
});
export type ExternalSource = z.infer<typeof externalSourceProps>;
export type Moment = ExternalSource["moments"][number];
