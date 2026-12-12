use super::*;

#[test]
fn the_head_and_checkpoint_are_paired() {
    let head: Head = serde_json::from_str(include_str!("head.json")).unwrap();
    assert_eq!(head.revision, install::MODEL.revision);
    assert_eq!(head.weight.len(), 6);
    assert!(head
        .weight
        .iter()
        .all(|row| row.len() == 1024 && row.iter().all(|x| x.is_finite())));
    assert_eq!(head.support_min, 0.95);
    assert_eq!(head.conflict_min, 0.5);
}

#[test]
fn no_prediction_can_approve_a_claim_on_its_own() {
    let verdict = |scores: &[f32]| decide(&[scores, &[0.8, 0.1, 0.1]].concat(), 0.95, 0.5).unwrap();
    assert_eq!(
        decide(&[0.99, 0.01, 0.0, 0.9, 0.1, 0.0, 0.1, 0.9, 0.0], 0.95, 0.5).unwrap(),
        Verdict::Unknown
    );
    assert_eq!(
        verdict(&[0.95, 0.04, 0.01, 0.6, 0.3, 0.1]),
        Verdict::Supports
    );
    assert_eq!(
        verdict(&[0.94, 0.05, 0.01, 0.99, 0.01, 0.0]),
        Verdict::Unknown
    );
    assert_eq!(verdict(&[0.99, 0.01, 0.0, 0.4, 0.6, 0.0]), Verdict::Unknown);
    assert_eq!(
        verdict(&[0.1, 0.3, 0.6, 0.1, 0.3, 0.6]),
        Verdict::Contradicts
    );
    assert_eq!(verdict(&[0.1, 0.3, 0.6, 0.1, 0.6, 0.3]), Verdict::Unknown);
    assert_eq!(verdict(&[0.0, 1.0, 0.0, 0.1, 0.3, 0.6]), Verdict::Unknown);
    assert!(decide(&[0.98; 3], 0.95, 0.5).is_err());
    assert!(decide(
        &[1.0, f32::NAN, 0.0, 0.99, 0.01, 0.0, 1.0, 0.0, 0.0],
        0.95,
        0.5
    )
    .is_err());
    assert!(decide(&[1.0; 9], 0.95, 0.5).is_err());
}

#[test]
#[ignore = "requires CHATGSD_EVIDENCE_MODEL_DIR pointing at the pinned large checkpoint"]
fn parity_with_python_and_no_truncation() {
    let dir = std::env::var("CHATGSD_EVIDENCE_MODEL_DIR").unwrap();
    let start = Instant::now();
    let model = Model::load(Path::new(&dir)).unwrap();
    let loaded = start.elapsed();
    let rows = include_str!("../../../../evals/document-analysis/tuning.jsonl");
    let expected: Vec<[f32; 9]> = serde_json::from_str(include_str!(
        "../../../../evals/document-analysis/parity.json"
    ))
    .unwrap();
    let pairs = rows
        .lines()
        .flat_map(|line| {
            let row: serde_json::Value = serde_json::from_str(line).unwrap();
            ["supports", "unknown", "contradicts"].map(|label| Pair {
                passage: row["passage"].as_str().unwrap().to_string(),
                claim: row[label].as_str().unwrap().to_string(),
            })
        })
        .collect::<Vec<_>>();
    assert_eq!(expected.len(), pairs.len());
    let mut worst = 0.0f32;
    for (pairs, reference) in pairs.chunks(MAX_PAIRS).zip(expected.chunks(MAX_PAIRS)) {
        let enc = pairs
            .iter()
            .map(|p| model.encode(p).unwrap().unwrap())
            .collect::<Vec<_>>();
        let actual = model.scores(&enc).unwrap();
        assert_eq!(actual.len(), reference.len());
        for (got, want) in actual.iter().zip(reference) {
            assert_eq!(got.len(), want.len());
            for (a, b) in got.iter().zip(want) {
                assert!(
                    (a - b).abs() < 0.0001,
                    "mismatched probabilities {got:?} vs {want:?}"
                );
                worst = worst.max((a - b).abs());
            }
            let verdict = |x| decide(x, model.support_min, model.conflict_min).unwrap();
            assert_eq!(verdict(got), verdict(want));
        }
    }
    eprintln!(
        "Evidence parity on {} pairs, max diff {worst}, load {loaded:?}, inference {:?}",
        pairs.len(),
        start.elapsed() - loaded
    );
    let mut pairs = pairs.into_iter();
    let support = pairs.next().unwrap();
    let conflict = pairs.nth(1).unwrap();
    let long = Pair {
        claim: "The board approved it.".into(),
        passage: "Approved. ".repeat(380) + "It was withdrawn.",
    };
    assert_eq!(
        model.check(&[conflict, long, support]).unwrap(),
        [Verdict::Contradicts, Verdict::TooLong, Verdict::Supports]
    );
    let many = Pair {
        claim: "The board approved it.".into(),
        passage: "Unrelated text.\r\n \r\n".repeat(MAX_PARAGRAPHS + 1),
    };
    assert_eq!(model.check(&[many]).unwrap(), [Verdict::TooLong]);
    let note = "# Vendor response\n\nThe provider says it reviews employee access monthly. The assessor has not seen review records.\n\nAn external reviewer checked ten personnel files and found a training record for every person in the sample.\n";
    let cases = [
        "The provider had its monthly access reviews independently verified.",
        "The provider says it reviews access monthly.",
        "The provider reviews access every month.",
    ]
    .map(|claim| Pair {
        passage: note.into(),
        claim: claim.into(),
    });
    assert_eq!(
        model.check(&cases).unwrap(),
        [Verdict::Unknown, Verdict::Supports, Verdict::Unknown]
    );

    // Exercise the complete app policy (including paragraph checks), keeping
    // the 879 MB checkpoint loaded only once across both reference sets.
    let reference: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../evals/document-analysis/results.json"
    ))
    .unwrap();
    let verdicts = reference["app_verdicts"].as_object().unwrap();
    let rows = include_str!("../../../../evals/document-analysis/final.jsonl");
    assert_eq!(rows.lines().count(), verdicts.len());
    for line in rows.lines() {
        let row: serde_json::Value = serde_json::from_str(line).unwrap();
        let id = row["id"].as_str().unwrap();
        let cases = ["supports", "unknown", "contradicts"].map(|label| Pair {
            passage: row["passage"].as_str().unwrap().to_owned(),
            claim: row[label].as_str().unwrap().to_owned(),
        });
        let actual = serde_json::to_value(model.check(&cases).unwrap()).unwrap();
        assert_eq!(actual, verdicts[id], "verdict mismatch on {id}");
    }
}
