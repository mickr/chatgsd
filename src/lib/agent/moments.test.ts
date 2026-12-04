import { describe, expect, it } from "vitest";
import { meetingContext, stretchesOf, takeOf, type MeetingRead, type StretchRead } from "./moments";
import type { Turn } from "./transcript";

const turn = (index: number, text = `Point number ${index} about the checkout work.`): Turn =>
  ({ speaker: index % 2 ? "Ravi" : "Ana", at: `${index}:00`, text, continued: false });
const none: StretchRead = { decision: null, commitment: null, risk: null, ticket: null, openQuestion: null, bearsOnNote: null, importance: null };
const read = (stretches: Array<Partial<StretchRead>>, meeting: Partial<MeetingRead> = {}): MeetingRead =>
  ({ kind: null, worthReading: null, leftOpen: null, bearsOnNote: null, stretches: stretches.map((answers) => ({ ...none, ...answers })), ...meeting });

describe("stretchesOf", () => {
  it("cuts a short meeting into stretches of a few turns, covering every turn once", () => {
    const turns = Array.from({ length: 60 }, (_, index) => turn(index));
    const stretches = stretchesOf(turns);
    expect(stretches.length).toBeGreaterThan(1);
    expect(stretches[0]).toMatchObject({ from: 0, at: "0:00" });
    expect(stretches[0].turns[0]).toBe("Ana: Point number 0 about the checkout work.");
    stretches.forEach((stretch, index) => expect(stretch.from).toBe(index ? stretches[index - 1].to : 0));
    expect(stretches[stretches.length - 1].to).toBe(60);
  });

  it("keeps a long meeting to one call's worth of stretches, each small enough to send", () => {
    // About four hours of talk.
    const turns = Array.from({ length: 3000 }, (_, index) => turn(index, "word ".repeat(80 + (index % 7) * 10)));
    const stretches = stretchesOf(turns);
    expect(stretches.length).toBeLessThanOrEqual(48);
    expect(stretches[stretches.length - 1].to).toBe(3000);
    for (const stretch of stretches) expect(stretch.turns.join("").length).toBeLessThanOrEqual(5000);
  });

  it("cuts a single turn too long to send", () => {
    const [stretch] = stretchesOf([turn(0, "x".repeat(9000))]);
    expect(stretch.turns[0].length).toBeLessThanOrEqual(5000);
    expect(stretch.turns[0].endsWith("…")).toBe(true);
  });
});

describe("takeOf", () => {
  const stretches = stretchesOf(Array.from({ length: 40 }, (_, index) => turn(index, "y".repeat(400))));

  it("calls out only what the model is sure of", () => {
    const take = takeOf(read([
      { decision: 0.9, risk: 0.69, importance: 2 },
      { commitment: 0.7, ticket: 0.95, bearsOnNote: 0.8 },
      { openQuestion: 0.5 },
    ], { kind: "design", worthReading: 0.86, leftOpen: 0.14, bearsOnNote: null }), stretches);
    expect(take).toMatchObject({ kind: "design", worthReading: true, leftOpen: false, bearsOnNote: false });
    expect(take.moments.map((moment) => moment.tags)).toEqual([["decision"], ["commitment", "ticket", "note"]]);
    expect(take.moments[0]).toMatchObject({ from: stretches[0].from, to: stretches[0].to, at: "0:00" });
  });

  it("keeps the most important moments when many are flagged, in meeting order", () => {
    const answers = stretches.map((_, index) => ({ risk: 0.9, importance: index === 1 ? 0.2 : 1 + index / 10 }));
    const take = takeOf(read(answers), stretches);
    expect(stretches.length).toBeGreaterThan(8);
    expect(take.moments.length).toBe(8);
    expect(take.moments.map((moment) => moment.from)).not.toContain(stretches[1].from);
    expect(take.moments.map((moment) => moment.from)).toEqual([...take.moments.map((moment) => moment.from)].sort((a, b) => a - b));
  });

  it("keeps a decision over moments that only bear on the note, however important those look", () => {
    const answers = stretches.map((_, index) => (index === 5 ? { decision: 0.8, importance: 0.5 } : { bearsOnNote: 0.9, importance: 2.5 }));
    const take = takeOf(read(answers), stretches);
    expect(take.moments.map((moment) => moment.tags[0])).toContain("decision");
  });

  it("still shows a meeting's one risk when decisions alone would fill the list", () => {
    const answers = stretches.map((_, index) => (index === 3 ? { risk: 0.8, importance: 0.1 } : { decision: 0.9, importance: 2 }));
    expect(takeOf(read(answers), stretches).moments.map((moment) => moment.tags[0])).toContain("risk");
  });
});

describe("meetingContext", () => {
  const transcript = { summary: "Cards first.", people: [], turns: [turn(0)] };

  it("asks about the open note only when it has something in it", () => {
    const stretches = stretchesOf(transcript.turns);
    expect(meetingContext("Sync", transcript, stretches, { title: "Plan", content: "  " }).note).toBeNull();
    expect(meetingContext("Sync", transcript, stretches, null).note).toBeNull();
    const context = meetingContext("Sync", transcript, stretches, { title: "Plan", content: "z".repeat(9000) });
    expect(context.note!.text.length).toBeLessThanOrEqual(8000);
    expect(context.stretches).toEqual([{ at: "0:00", turns: ["Ana: Point number 0 about the checkout work."] }]);
  });
});
