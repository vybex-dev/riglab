# Results

The shipped policy (**v1, `riglab_rough_8250`**) was scored on fixed 500-case test sets with a fixed seed (`12345`) that fixes body mass, grip, motor strength and start pose.

| Test | Passed | Rate | Pass rule |
|---|---:|---:|---|
| Walk (flat) | 498 / 500 | 99.6 % | no fall |
| Slope (up to 15°) | 490 / 500 | 98.0 % | no fall, moves ≥ 2.5 m, reaches ≥ 50 % of the asked speed |
| Stairs (3–8 cm) | 482 / 500 | 96.4 % | no fall, moves ≥ 2.5 m, reaches ≥ 50 % of the asked speed |
| Mountain (1.2 m, 12–15°) | 399 / 500 | 79.8 % | no fall and reaches the summit plateau within 20 s |

Training randomises body mass (about 0.8–1.2×), motor strength (0.8–1.2×), foot friction and centre of mass, and applies random shoves.

**What did not work.** A continued run (`rough9`, resumed from 8250) did not improve the mountain score (best 385 / 500, against 399 / 500 for v1). The mountain is the known weak spot, and it is documented as such rather than hidden. The run, its numbers and the other known gaps are in the [Failure ledger](/failure-ledger); the raw note is in [`VERSIONS.md`](https://github.com/vybex-dev/riglab/blob/main/VERSIONS.md).
