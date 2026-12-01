import Lake
open Lake DSL

package stopbarkernel

@[default_target]
lean_lib StopbarKernel where
  roots := #[`Cert, `Kernel, `Cyclic, `Progress, `StepLaw, `Steps, `History, `Sets, `Live, `NonTerm, `Ghost, `Sums, `Refine, `Bridge, `BridgeRules, `Data, `Rationals, `KInd, `Count, `CountMachine, `GhostMap, `QAlpha, `StopbarKernel]
