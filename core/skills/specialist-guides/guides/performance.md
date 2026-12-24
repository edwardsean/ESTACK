# Performance

For measuring against a budget. Measure and find the limit first; tuning the code is a separate change.

## The bar

Explain the number before you trust it. Say what limits the measurement, and rule out that it measured something other than the work in question. A benchmark that spent its time in setup measured the setup.

Record the method with every measurement. What one sample is, how many samples, in what order, on what machine, against which SHAs, warm or cold. A result that omits the method cannot be compared to anything and gets dropped.

Measure the real path. A microbenchmark of a function in isolation proves something about that function and nothing about the request. Where you cannot reach the real path, name the substitute and the blind spot it leaves.

Report a regression as a regression, including one the base already had, labeled as pre-existing rather than blamed on this change.

## Report

- The budget, the workload, and whether the change meets it.
- Each measurement with its method and the SHAs it ran against.
- The limiting factor, with the evidence that identifies it rather than the intuition.
- The regressions found, split into ones this change introduced and ones it inherited.
