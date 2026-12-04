git diff --stat: 4 files changed, 212 insertions(+), 97 deletions(-)
bench (local, 10 runs): sync latency p50 1800ms -> 240ms
idle cpu: 3.5% -> 0.9%
test result: ok. 91 passed; 0 failed
watcher docs: events may be dropped above 8,000 changes in one batch; network drives unsupported
Ingrid Solberg: I'll add a stress test for big batches before the December 9 release
