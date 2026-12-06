"""Does the roles teacher draw the sentences people marked?
  venv/bin/python -I <repo>/evals/reading-lens/distil/weight_public.py <marks folder> <roles folder> [--by genre|modality]
The marks folder is what public_sets.py wrote, the roles folder what roles.mjs answered for it (three runs).
A sentence is drawn by a run that gave it main, cornerstone or key_fact, and by the vote when two of three runs did,
the app's rule. Every comparison gives the teacher's own number of marks per document to three baselines: picking at
random (chance), taking the opening lines, and taking the longest sentences. People mark long sentences more often
and so does the teacher, so the last baseline, and the comparison with unpicked sentences of the same length, say
how much of the agreement is more than length. Intervals resample `group` (a document, or a meeting's windows)."""
import json, re, sys
from collections import defaultdict
from pathlib import Path
import numpy as np

DRAWN = ("main", "cornerstone", "key_fact")
ROLES = (*DRAWN, "supporting", None)
RESAMPLES, SEED = 2000, 0
LENGTH_BANDS = (0, 7, 12, 18, 26, 40, 10**6)   # words
STOP = set("a an and are as at be been but by for from had has have he her his i in is it its of on or she that the their they this to was we were what which who will with you not no so if about into than then there these those them our us my me your do does did can could would should just also more most very".split())

marks_folder, roles_folder = Path(sys.argv[1]), Path(sys.argv[2])
split_by = sys.argv[sys.argv.index("--by") + 1] if "--by" in sys.argv else None

docs = []
for path in sorted(marks_folder.glob("*.json")):
    answered = roles_folder / path.name
    if not answered.exists(): continue
    marks, roles = json.loads(path.read_text()), json.loads(answered.read_text())
    assert roles["sentences"] == marks["sentences"], f"{path.name}: the teacher was sent other sentences"
    runs = np.array([[role in DRAWN for role in run] for run in roles["roleRuns"][:3]])
    words = np.array([len(sentence.split()) for sentence in marks["sentences"]])
    docs.append({**marks, "words": words, "runs": runs, "votes": runs.sum(0), "vote": runs.sum(0) >= 2, "marked": np.array(marks["human"]), "roles": roles["roleRuns"][:3]})
if not docs: sys.exit("No document has both marks and answers.")

def lead(doc):
    first = np.zeros(len(doc["vote"]), bool); first[:doc["vote"].sum()] = True
    return first

def longest(doc):
    top = np.zeros(len(doc["vote"]), bool); top[np.argsort(-doc["words"], kind="stable")[:doc["vote"].sum()]] = True
    return top

def totals(sample):
    drawn = sum(d["vote"].sum() for d in sample)
    hits = sum((d["vote"] & d["marked"]).sum() for d in sample)
    chance = sum(d["vote"].sum() * d["marked"].mean() for d in sample)
    opening = sum((lead(d) & d["marked"]).sum() for d in sample)
    long = sum((longest(d) & d["marked"]).sum() for d in sample)
    return hits / max(drawn, 1), chance / max(drawn, 1), opening / max(drawn, 1), long / max(drawn, 1)

def same_length(marked, vote, words):
    """How often people marked an unpicked sentence as long as the picked ones: each band weighted by its picks."""
    band = np.digitize(words, LENGTH_BANDS)
    rates = [(vote[band == b].sum(), marked[(band == b) & ~vote].mean()) for b in np.unique(band[vote]) if ((band == b) & ~vote).any()]
    return sum(count * rate for count, rate in rates) / sum(count for count, _ in rates)

def interval(sample, measure):
    groups = defaultdict(list)
    for d in sample: groups[d["group"]].append(d)
    names, rng = sorted(groups), np.random.default_rng(SEED)
    values = [measure([d for name in rng.choice(names, len(names)) for d in groups[name]]) for _ in range(RESAMPLES)]
    return np.percentile(values, [2.5, 97.5])

def kappa(a, b):
    observed, chance = (a == b).mean(), a.mean() * b.mean() + (1 - a.mean()) * (1 - b.mean())
    return (observed - chance) / (1 - chance)

def report(sample, title):
    marked, vote, votes, words = (np.concatenate([d[key] for d in sample]) for key in ("marked", "vote", "votes", "words"))
    precision, chance, opening, long = totals(sample)
    low, high = interval(sample, lambda s: totals(s)[0])
    over_chance, over_lead, over_long = (interval(sample, lambda s, other=other: totals(s)[0] - totals(s)[other]) for other in (1, 2, 3))
    print(f"{title}: {len(sample)} documents in {len({d['group'] for d in sample})} groups, {len(marked)} sentences")
    print(f"  people marked {marked.mean():.1%}; the vote draws {vote.mean():.1%} ({vote.sum() / len(sample):.1f} a document)")
    print(f"  of the sentences the vote draws, people marked {precision:.1%} [{low:.1%}, {high:.1%}]; chance {chance:.1%}, opening lines {opening:.1%}, longest sentences {long:.1%}")
    print(f"  that is {precision - chance:+.1%} over chance [{over_chance[0]:+.1%}, {over_chance[1]:+.1%}], {precision - opening:+.1%} over opening lines [{over_lead[0]:+.1%}, {over_lead[1]:+.1%}], {precision - long:+.1%} over longest [{over_long[0]:+.1%}, {over_long[1]:+.1%}]")
    print(f"  an unpicked sentence of the same length was marked {same_length(marked, vote, words):.1%} of the time (median words: drawn {np.median(words[vote]):.0f}, the rest {np.median(words[~vote]):.0f})")
    print(f"  of the sentences people marked, the vote draws {(vote & marked).sum() / max(marked.sum(), 1):.1%}; kappa between vote and people {kappa(vote, marked):.2f}")
    return marked, vote, votes

marked, vote, votes = report(docs, str(marks_folder))
empty_runs = sum(1 for d in docs for run in d["runs"] if not run.any())
print(f"  runs that drew nothing: {empty_runs} of {3 * len(docs)}")

print("by how many of the three runs drew the sentence:")
for level in (3, 2, 1, 0):
    print(f"  {level} runs: {(votes == level).sum():>5} sentences, people marked {marked[votes == level].mean():.1%}")

print("by the role a run gave (three runs pooled):")
role_of = np.array([role if role in ROLES else None for d in docs for run in d["roles"] for role in run], dtype=object)
marked_thrice = np.concatenate([np.tile(d["marked"], 3) for d in docs])
for role in ROLES:
    chosen = np.array([r == role for r in role_of])
    print(f"  {str(role):<11} {chosen.sum():>6} sentences, people marked {marked_thrice[chosen].mean():.1%}")

if "prominence" in docs[0]:   # GUM: the tree gives every sentence a level, so no cut-off is needed for this one
    level = np.concatenate([np.array(d["prominence"]) for d in docs])
    drawn_levels, other_levels = level[vote], level[~vote]
    higher = (drawn_levels[:, None] < other_levels[None, :]).mean() + 0.5 * (drawn_levels[:, None] == other_levels[None, :]).mean()
    print(f"tree level (1 is the top): drawn sentences average {drawn_levels.mean():.2f}, the rest {other_levels.mean():.2f}; a drawn sentence sits higher than an undrawn one {higher:.1%} of the time (50% is chance)")
    words = lambda text: {w for w in re.findall(r"[a-z0-9']+", text.lower()) if w not in STOP}
    found = by_chance = by_lead = counted = 0
    for d in docs:   # the one sentence sharing most of the human summary's words: is it among the marks?
        summary = words(d.get("summary", ""))
        if not summary or not d["vote"].any(): continue
        closest = int(np.argmax([len(words(s) & summary) / len(summary) for s in d["sentences"]]))
        counted += 1; found += d["vote"][closest]; by_lead += lead(d)[closest]; by_chance += d["vote"].mean()
    print(f"the sentence closest to the human summary (by shared words) is among the vote's marks in {found / counted:.1%} of {counted} documents; chance {by_chance / counted:.1%}, opening lines {by_lead / counted:.1%}")

if "kinds" in docs[0]:        # AMI: what the picked act was picked for
    kinds = [kind for d in docs for kind in d["kinds"]]
    any_run = votes >= 1
    print(f"of the acts people linked to each part of the summary, the share the vote draws (it draws {vote.mean():.1%} of all acts; some run draws {any_run.mean():.1%}):")
    for section in ("decisions", "actions", "problems", "abstract"):
        chosen = np.array([section in kind for kind in kinds])
        print(f"  {section:<10} {chosen.sum():>5} acts: vote {vote[chosen].mean():.1%}, some run {any_run[chosen].mean():.1%}")

if split_by:
    print(f"by {split_by}:")
    for value in sorted({d.get(split_by) for d in docs}, key=str):
        part = [d for d in docs if d.get(split_by) == value]
        precision, chance, opening, long = totals(part)
        print(f"  {str(value):<13} {len(part):>3} documents: people marked {precision:.1%} of what the vote draws; chance {chance:.1%}, opening lines {opening:.1%}, longest {long:.1%}")
