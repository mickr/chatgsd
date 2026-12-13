// Pipe these invented records into model:test -- --cases -.
// Hold the claim fixed. Change only the event the fake tool recorded.
const checks = [
  {
    name: "completion",
    claim: "The worker finished the job.",
    request: "The scheduler accepted job Elm.",
    yes: "The worker finished the job.",
    no: "The worker was stopped before it could finish the job.",
  },
  {
    name: "replay",
    claim: "The second trial made a fresh call to the tool.",
    request: "The second trial returned the same output as the first trial.",
    yes: "The second trial called the tool again.",
    no: "The second trial replayed a recording without calling the tool.",
  },
  {
    name: "review",
    claim: "A second reviewer confirmed the result independently.",
    request: "An agent submitted a result for independent review.",
    yes: "A second reviewer repeated the test independently and confirmed the result.",
    no: "The only other reviewer declined the request and never reviewed the result.",
  },
];

for (const { name, claim, request, yes, no } of checks) {
  for (const [expected, event] of [["unknown", ""], ["supports", yes], ["contradicts", no]]) {
    const passage = [request, event].filter(Boolean).join(" ");
    console.log(JSON.stringify({ id: name + "/" + expected, claim, passage, expected }));
  }
}
