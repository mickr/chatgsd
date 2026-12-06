"""Turn two public corpora into documents the roles teacher can read, with the marks people gave them kept beside.
  venv/bin/python -I <repo>/evals/reading-lens/distil/public_sets.py ami <unpacked AMI manual annotations> <out folder> [meetings | all]
  venv/bin/python -I <repo>/evals/reading-lens/distil/public_sets.py icsi <unpacked ICSIplus> <out folder>
  venv/bin/python -I <repo>/evals/reading-lens/distil/public_sets.py gum <unpacked GUM> <out folder> [documents per genre]
Each output file is {file, group, sentences, human, ...}: `human` says, per sentence, whether people marked it.
The teacher is only ever sent `sentences` (roles.mjs), so the marks cannot leak into its answer.

AMI (CC BY 4.0): a meeting's dialogue acts in spoken order. `human` is the extractive summary, the acts an
annotator picked as carrying the meeting; `speakers` is who said each act, as the corpus's letter; `kinds` names the summary sections each picked act was linked to
(abstract, actions, decisions, problems). Acts under three words are left out, as the app's splitter would not
keep them as sentences, and a meeting is cut into equal windows of at most 120 acts because the prompt takes 150.

ICSI (CC BY 4.0): the same scheme on real research-group meetings, which are longer and more technical. Where a
student on a course also summarised the meeting, `others` holds each student's picks, so two people can be compared.

GUM (annotations CC BY 4.0, texts under their own licences): a document's sentences without its headings, which
the app never sends. `prominence` is GUM's s_prominence, the rank of the sentence's shallowest clause in the
hand-drawn discourse tree; `human` is prominence 1, the sentences at the top of the tree. Reddit is left out
because its text is not distributed."""
import json, math, random, re, sys
import xml.etree.ElementTree as ET
from collections import defaultdict
from pathlib import Path

NITE_ID = "{http://nite.sourceforge.net/}id"
MIN_WORDS, WINDOW, MIN_SENTENCES, MAX_SENTENCES, SEED = 3, 120, 5, 150, 0
ATTACHED = {".", "CM", "APOSS", "RQUOTE", "HYPH"}               # ICSI word classes written against the word before
LAYOUT = {"ami": {"words": "words", "acts": "dialogueActs", "act_file": "dialog-act", "picks": "extractive", "written": "abstractive", "others": None},
          "icsi": {"words": "Words", "acts": "DialogueActs", "act_file": "dialogue-acts", "picks": "Contributions/Summarization/extractive",
                   "written": "Contributions/Summarization/abstractive", "others": "Contributions/ExtractiveSummaries"}}

def span(href, order):
    """The ids an NXT pointer covers: `file#id(a)` or `file#id(a)..id(b)`, in the file's own order."""
    ids = re.findall(r"id\(([^)]+)\)", href) or [href.split("#")[1]]
    first, last = order[ids[0]], order[ids[-1]]
    return [name for name, place in order.items() if first <= place <= last]

def children(path):
    return list(ET.parse(path).getroot())

def nxt_meeting(root, meeting, layout):
    acts = {}                                                   # act id -> (start time, text, word count)
    for words_path in sorted((root / layout["words"]).glob(f"{meeting}.*.words.xml")):
        speaker = words_path.name.split(".")[1]
        acts_path = root / layout["acts"] / f"{meeting}.{speaker}.{layout['act_file']}.xml"
        if not acts_path.exists(): continue
        words = children(words_path)
        order = {word.get(NITE_ID): place for place, word in enumerate(words)}
        for act in children(acts_path):
            child = act.find("{http://nite.sourceforge.net/}child")
            if child is None: continue
            covered = [words[order[name]] for name in span(child.get("href"), order)]
            spoken = [word for word in covered if word.tag == "w" and word.text]
            attached = lambda word: word.get("punc") or word.get("c") in ATTACHED
            text = "".join(("" if attached(word) else " ") + word.text for word in spoken).strip()
            count = sum(1 for word in spoken if not attached(word))
            starts = [float(word.get("starttime")) for word in covered if word.get("starttime")]
            if starts: acts[act.get(NITE_ID)] = (min(starts), text, count, speaker)
    act_order = defaultdict(dict)                               # per speaker file, for ranges
    for speaker_file in sorted((root / layout["acts"]).glob(f"{meeting}.*.{layout['act_file']}.xml")):
        for place, act in enumerate(children(speaker_file)): act_order[speaker_file.name][act.get(NITE_ID)] = place
    pointed = lambda href: span(href, act_order[href.split("#")[0]])
    picks_of = lambda path: {name for summary in children(path) for child in summary for name in pointed(child.get("href"))}
    picked = picks_of(root / layout["picks"] / f"{meeting}.extsumm.xml")
    others = [picks_of(path) for path in sorted((root / layout["others"]).glob(f"*/{meeting}.summary.xml"))] if layout["others"] else []
    section_of = {sentence.get(NITE_ID): section.tag for section in children(root / layout["written"] / f"{meeting}.abssumm.xml") for sentence in section}
    kinds = defaultdict(set)
    for link in children(root / layout["picks"] / f"{meeting}.summlink.xml"):
        ends = {pointer.get("role"): pointer.get("href") for pointer in link}
        section = section_of.get(re.findall(r"id\(([^)]+)\)", ends["abstractive"])[0])
        for name in pointed(ends["extractive"]): kinds[name].add(section)
    kept = sorted((start, name, text, speaker) for name, (start, text, count, speaker) in acts.items() if count >= MIN_WORDS)
    dropped_picks = sum(1 for name in picked if name in acts and acts[name][2] < MIN_WORDS)
    return [{"sentence": text, "speaker": speaker, "human": name in picked, "kinds": sorted(k for k in kinds[name] if k), "others": [name in other for other in others]} for _, name, text, speaker in kept], dropped_picks

def meetings_of(root, out, meetings, corpus="ami"):
    layout = LAYOUT[corpus]
    available = sorted(path.name.split(".")[0] for path in (root / layout["picks"]).glob("*.extsumm.xml") if (root / layout["written"] / path.name.replace("extsumm", "abssumm")).exists())
    rng, chosen, groups = random.Random(SEED), [], set()
    for phase in "abcd" if meetings else "":                    # the four meetings of a project differ: kick-off to final review
        pool = [m for m in available if m.endswith(phase) and m[:-1] not in groups]
        for meeting in rng.sample(pool, meetings // 4): chosen.append(meeting); groups.add(meeting[:-1])
    chosen = chosen or available                                # `all`: every meeting, for training on people's marks
    acts_total = picks_total = dropped_total = windows_total = 0
    for meeting in sorted(chosen):
        rows, dropped = nxt_meeting(root, meeting, layout)
        windows = math.ceil(len(rows) / WINDOW)
        size = math.ceil(len(rows) / windows)
        for index in range(windows):
            part = rows[index * size:(index + 1) * size]
            name = f"{meeting}-{index + 1:02d}"
            (out / f"{name}.json").write_text(json.dumps({"file": name, "group": meeting, "sentences": [row["sentence"] for row in part], "speakers": [row["speaker"] for row in part], "human": [row["human"] for row in part], "kinds": [row["kinds"] for row in part],
                                                         **({"others": [[row["others"][i] for row in part] for i in range(len(part[0]["others"]))]} if part[0]["others"] else {})}))
        acts_total += len(rows); picks_total += sum(row["human"] for row in rows); dropped_total += dropped; windows_total += windows
    print(f"{corpus.upper()}: {len(chosen)} meetings of {len(available)}, {windows_total} windows, {acts_total} acts kept, {picks_total} picked by people ({picks_total / acts_total:.1%}); {dropped_total} picked acts were under {MIN_WORDS} words and left out")

def gum_document(path):
    meta, rows, block, pending = {}, [], "", {}
    for line in path.read_text().splitlines():
        if line.startswith("# meta::"): key, _, value = line[8:].partition(" = "); meta[key] = value
        elif line.startswith("# newpar_block = "): block = line.split(" = ")[1].split()[0]
        elif line.startswith("# s_prominence = "): pending["prominence"] = int(line.split(" = ")[1])
        elif line.startswith("# text = "): rows.append({"sentence": line[9:], "block": block, **pending}); pending = {}
    return meta, [row for row in rows if row["block"] != "head"]

def gum(root, out, per_genre):
    by_genre = defaultdict(list)
    for path in sorted((root / "dep").glob("GUM_*.conllu")):
        genre = path.name.split("_")[1]
        if genre != "reddit": by_genre[genre].append(path)
    rng, written, sentences_total, top_total = random.Random(SEED), 0, 0, 0
    for genre, paths in sorted(by_genre.items()):
        usable = [(path, *gum_document(path)) for path in paths]
        usable = [item for item in usable if MIN_SENTENCES <= len(item[2]) <= MAX_SENTENCES and all("prominence" in row for row in item[2])]
        for path, meta, rows in rng.sample(usable, min(per_genre, len(usable))):
            name = path.stem
            prominence = [row["prominence"] for row in rows]
            (out / f"{name}.json").write_text(json.dumps({"file": name, "group": name, "genre": genre, "modality": meta.get("modality"), "summary": re.sub(r"^\([^)]*\)\s*", "", meta.get("summary1", meta.get("summary", ""))),
                                                         "sentences": [row["sentence"] for row in rows], "prominence": prominence, "human": [level == 1 for level in prominence]}))
            written += 1; sentences_total += len(rows); top_total += sum(level == 1 for level in prominence)
    print(f"GUM: {written} documents from {len(by_genre)} genres, {sentences_total} sentences, {top_total} at the top of the tree ({top_total / sentences_total:.1%})")

corpus, source, out = sys.argv[1], Path(sys.argv[2]), Path(sys.argv[3])
out.mkdir(parents=True, exist_ok=True)
size = sys.argv[4] if len(sys.argv) > 4 else {"ami": "16", "icsi": "all", "gum": "8"}[corpus]
if corpus == "gum": gum(source, out, int(size))
else: meetings_of(source, out, 0 if corpus == "icsi" or size == "all" else int(size), corpus)
