# Glossary

**Activity.** Evidence that a process is doing something: its process tree
used CPU, or its output grew, within a recent window. Activity is not
progress; a spinning loop is active.

**Activity-based timeout (soft limit).** A limit that, once passed, lets a
run continue while it is active and stops it when idle or at the hard cap.

**Bell.** A watcher that blocks until there is something new and prints a
capped amount, instead of polling and printing every time.

**Content hash.** A hash of the bytes of an input. Equal hashes mean equal
content, whatever the file's name, timestamp or location.

**Edit loop.** The cycle from changing code to seeing the effect. Its cost is
paid hundreds of times a day.

**Evidence run (proof).** A full, real run whose result is shown to a person
or gates a release. It bypasses caches and never comes from a fast path.

**Fail-fast.** Stopping the remaining parallel jobs once one gating job has
failed, because the overall result can no longer change.

**Flaky.** The same input gave different results. Established by counting
passes and failures on an identical input key, not by impression.

**Hang.** A process that is alive and doing nothing: no CPU, no I/O, no
output. A silent log alone is not a hang.

**Hard cap.** The absolute limit of a soft-limited run, whatever it is
doing. It bounds the case where activity never ends.

**Headroom.** Measured spare capacity on a machine (CPU and memory over
several fresh samples), used to decide whether one more job fits.

**Idle-held slot.** An exclusive slot on a scarce machine, held by a job
that is not currently loading the machine.

**Input key.** A value that identifies what a run was given: a tree id, a
content hash of the files it reads, plus tool versions. Same key, same work.

**Ledger.** A file with one line per run of anything slow: time, label,
input key, seconds, exit code.

**No-op detection.** A step noticing that its inputs are unchanged since its
last success, and doing nothing.

**Pass reuse.** Skipping a job because it already passed on an identical
input key. Red is never reused.

**Quarantine.** A flaky test keeps running and reporting but does not gate,
with its evidence recorded and a date by which it is fixed or deleted.

**Repeat.** A run with the same label and input key as an earlier green run.

**Stall.** Activity without progress: the same step failing repeatedly, or
no verified result for a long time.

**Wall time.** Elapsed real time, as experienced by whoever is waiting.
Distinct from CPU time.

**Warm / ephemeral runner.** A runner that keeps state (caches, checkouts)
between jobs, versus one created fresh for each job.
