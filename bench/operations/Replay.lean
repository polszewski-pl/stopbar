-- Executable projection of Kern.MReach for the scalar Stopbar machine.
-- Read one parameter pair per reset, then one nine-field input per step.
import StopbarKernel
open Kern

def main : IO Unit := do
  let m := stopbar_kernel_machine.f.m
  unless m.inputs == (List.range 9).map (· + 2) && m.maps0.isEmpty && m.writes.isEmpty do
    throw (IO.userError "unsupported input or map layout")
  let stdin ← IO.getStdin
  let empty := fun (_ _ : Nat) => 0
  let mut state : Array Nat := #[]
  repeat
    let line ← stdin.getLine
    if line.isEmpty then break
    let some ns := (line.trimAscii.toString.splitOn " ").mapM String.toNat?
      | throw (IO.userError "non-natural field")
    let row := ns.toArray
    let init := row.size == 2
    unless init || (row.size == 9 && state.size == 32) do
      throw (IO.userError "invalid trace")
    let prev := state
    let env := if init then (fun i => row[i]?.getD 0)
      else withInputs m.inputs (fun i => prev[i]!) (fun i => row[i - 2]!)
    unless evalC env empty m.pre do throw (IO.userError "invalid parameters")
    if !init && !(evalC env empty m.assume) then
      IO.println "refused"
    else
      let next := applyS (if init then m.init else m.step) env empty
      state := ((List.range 32).map next).toArray
      IO.println (String.intercalate " " ((state.toList.drop 11).map toString))
